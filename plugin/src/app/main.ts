import {type App, FileSystemAdapter, Modal, Notice, Platform, Plugin, PluginSettingTab, Setting, TFile, apiVersion, requestUrl, requireApiVersion, setIcon, type SettingDefinitionGroup, type SettingDefinitionRender} from 'obsidian';
import {type Extension} from '@codemirror/state';
import {WORKER_AUTO_UPDATE} from '../noticeText';
import {say} from '../notice';
import {type VaultSettings,carryOver,cleanName,deviceNames,followedSettings,vaultSettings} from '../ui/memberSettings';
import {hex,sha256,unhex} from '../../../protocol/ownsync';
import {RecoverModal,createVault,removeEngineDevice,replaceRecovery,showRemovedDevice,exportRemovedNotes} from '../devices';
import {redactProblem} from '../diagnostics';
import {IdbStore} from '../idbStore';
import {type KeyPorts,type KeyState,VaultKeys,shortId,vaultIdOf} from '../keys';
import {noteUrl,parseOpenLink,parseSetupLink,trimHost} from '../links';
import {handlePairLink,showPairingCode,type PairingPreferences} from '../pairing';
import {SetupModal,openDashboard} from '../setup';
import {ListModal} from '../ui/listModal';
import {Flow} from '../ui/flow';
import {deletedList,historyList} from '../ui/recovery';
import {ClashBanners} from '../ui/clashBanners';
import {dayOf} from '../engine/calendar';
import {snapshotsToPrune} from '../../../server/src/snapshots';
import {desktopBackup} from '../import/desktopBackup';
import {chooseExportFolder, reviewPrivateCopies, type PrivateCopy} from '../ui/privateCopies';
import {moveScreen} from './moveScreen';
import {Files} from '../adapter/files';
import {loadMoveReader} from 'ownsync:move-reader';
import {SessionScreens} from '../ui/sessionScreens';
import type {Status} from '../engine/client/connection';
import {MAX_MARK,SHORT_ID_BYTES} from '../../../server/src/wire';
import {VaultSession} from '../session';
import {TypingStore} from '../adapter/typingCopy';
import {ClientDatabase} from '../engine/client/database';
import {OpenBudget} from '../engine/client/seal';
import {fetchRecords} from '../engine/client/membership';
import {StatusFlow,StatusModal,type SyncStatusState} from '../ui/status';

declare const OWNSYNC_OPEN_BYTES:number;

type State = Status | "not set up" | "starting";
type VaultTarget = { host: string; vaultId: string };
type PendingLeave = VaultTarget & { device: string; proof: string };
const UNFINISHED_MOVE = "The move isn’t finished on this device. Finish the move, then leave, or disable Ownsync. Your notes stay as ordinary files, and your private work and key stay here.";
const OTHER_IDENTITY = "The 0.2.6 store belongs to another device identity and is being kept.";
async function identityIn(name:string){
    const store=new IdbStore(name);
    try{return await store.get<KeyState>('keys')}finally{await store.close()}
}
const PENDING_LEAVES = "ownsync-pending-leaves";
const deviceOS = () => Platform.isIosApp ? "iOS" : Platform.isAndroidApp ? "Android" : Platform.isMacOS ? "macOS" : Platform.isWin ? "Windows" : Platform.isLinux ? "Linux" : "";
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
const STATUS_TEXT: Partial<Record<State, string>> = {
	"update needed": "Update needed",
	"daily limit": "Vault setup paused until the daily limit resets at midnight UTC",
	unauthorized: "the Worker rejected this vault's key",
	"needs owner code": "the Worker refused this vault's code",
	removed: "this device was removed from the vault",
	frozen: "paused: choose between two changes to the device list",
	deleted: "deleted on the Worker",
};

type Session = VaultSession & { keys:VaultKeys; transport:{readonly status:Status;offer():void;connect():void;disconnect():void} };
const unsafeExportName = new RegExp(String.raw`[<>:"|?*\\${String.fromCharCode(0)}-${String.fromCharCode(31)}]`, "g");

export function sanitizeExportName(name: string): string {
	return name.replace(unsafeExportName, "_");
}

export default class OwnsyncPlugin extends Plugin {
	// Only the creating device may send the owner code. Paired devices must never create a vault.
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
            copyDetails:()=>navigator.clipboard.writeText(this.diagnostics()),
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
            if(!activeDocument.hidden){void this.reportNames().catch(()=>{});this.snapshotDue()}
        });
        this.addCommand({id:'show-note-history',name:'Show note history',callback:()=>this.openHistory()});
        this.addCommand({id:'recently-deleted-notes',name:'Recently deleted notes',callback:()=>this.openDeleted()});
        this.addCommand({id:'vault-snapshots',name:'Vault snapshots',callback:()=>this.openSnapshotsModal()});
        this.addCommand({id:'unsaved-typing',name:'Unsaved typing',callback:()=>this.screens?.openTyping()});
        this.addCommand({id:'missing-files',name:'Gone from this device',callback:()=>this.screens?.openMissing()});
        this.addCommand({id:'show-status',name:'Show sync status',callback:()=>this.hasKey()?this.openStatus():say('Ownsync: not set up')});
        this.addCommand({id:'review-clashes',name:'Review clashes',callback:()=>this.screens?.openClashes()});
		this.addCommand({ id: "copy-diagnostics", name: "Copy diagnostics", callback: () => this.showDiagnostics() });
		// Paired from a link opened elsewhere (a QR code, the browser): the Set up screen has nothing left to do.
		this.registerObsidianProtocolHandler("ownsync-pair", (params) => void handlePairLink(this, params).then((ok) => { if (ok) this.setup?.close(); }));
		// Any web page can open this link: it only ever opens a note of this vault.
		this.registerObsidianProtocolHandler("ownsync-open", (params) => void this.openNoteLink(params));
		this.addCommand({ id: "copy-url", name: "Copy URL", checkCallback: (checking) => {
			const file = this.app.workspace.getActiveFile(), id = file && this.noteAt(file.path);
			return !!id && (checking || this.copyUrl(id), true);
		} });
		this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => {
			if(file instanceof TFile)menu.addItem(i=>i.setTitle("Show history").onClick(()=>this.openHistory(file.path)));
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
    private taking?:Promise<void>;
    private snapshotDue(){
        const s=this.session;
        if(!s||this.status!=='synced'||!this.snapshotsOn()||this.taking)return;
        const day=dayOf(Date.now()),key='ownsync-snapshot-day-'+hex(s.keys.vaultId)+'-'+hex(s.keys.me.id);
        if(Number(window.localStorage.getItem(key))>=day)return;
        this.taking=(async()=>{
            await s.client.settled();
            if(this.session!==s || this.status!=='synced')return;
            // A previous full pass recorded the day as done, here or on another device: no listing needed.
            if(await s.client.snapshotDayCached(day)){window.localStorage.setItem(key,String(day));return}
            const snapshots=await s.client.snapshots(),refs:{item:string;rev:number}[]=[],names:string[]=[];
            if(!snapshots.some(m=>dayOf(m.at)===day)){
                for(const item of (await s.ids()).sort()){
                    const {state,missing}=await s.review(item);
                    if(missing||state.placement||state.intent&&!state.intent.installed||state.attempts?.length)return;
                    if(state.base.path&&!state.base.deleted&&state.base.rev){refs.push({item,rev:state.base.rev});names.push(state.base.path)}
                }
                if(!refs.length||this.session!==s)return;
                try{await s.client.snapshotPut(refs,names)}
                catch(e){
                    // The Worker already holds today's snapshot: the listing was stale, and the day is done either way.
                    if(!(e instanceof Error && e.message==="Worker refused: day"))throw e;
                    window.localStorage.setItem(key,String(day));await s.client.snapshotDayDone(day);return
                }
            }
            if(this.session!==s)return;
            for(const m of snapshotsToPrune(snapshots.map(m=>({id:m.id,day:dayOf(m.at),size:0,complete:true})),day))
                await s.client.snapshotDelete(m.id);
            window.localStorage.setItem(key,String(day));
            await s.client.snapshotDayDone(day);
        })().catch(e=>{if(this.session===s)this.problem('taking a snapshot',e)}).finally(()=>this.taking=undefined);
    }
    openDeleted(){return this.screens?this.screens.recovery('deleted'):this.showLocalHistory()}
    openSnapshotsModal(){return this.screens?this.screens.recovery('snapshots'):say('Set up Ownsync to view vault snapshots.')}
    private openList(name:string){
        if(name==='missingFiles')this.screens?.openMissing();
        else if(name==='unsavedOffers')this.screens?.openTyping();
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
	private namesRead?:symbol;

	/** The vault's settings, from the Worker's last names reply; undefined from an older Worker (or before it answers). */
	private vaultSettings: VaultSettings | undefined;

	/** The owner's dashboard receives the device and vault names in plaintext. */
	async reportNames(): Promise<void> {
		const session = this.session;
		if (!session) return;
		const { keys } = session;
		// Only while caught up, this device's earlier choice, which the Worker keeps if the vault has none yet.
		const settings = this.status==="synced" ? carryOver(this.settings) : undefined;
		const removedDevice = keys.state.dashboardRemovals?.[0];
		const json = JSON.stringify({ device: shortId(keys.me.id), name: this.deviceName, vault: this.app.vault.getName(), settings, removedDevice });
		if (json === this.sentNames && Date.now() - this.namesAt < 60 * 60 * 1000) return; // and hourly, for `scoped`
		const body = new Uint8Array([...(await keys.token()), ...new TextEncoder().encode(json)]);
		if (session !== this.session) return;
		const receivedWhileReading = Symbol();
		this.namesRead = receivedWhileReading;
		const res = await requestUrl({ url: `${this.settings.host}/vault/${hex(keys.vaultId)}/names`, method: "POST", body: body.buffer, throw: false }).catch(() => null);
		if (this.namesRead !== receivedWhileReading) return;
		if (res?.status !== 200 || session !== this.session) { this.namesRead = undefined; return; }
		this.sentNames = json;
		this.namesAt = Date.now();
		const reply = res.json as { latest?: unknown; worker?: unknown; names?: unknown; settings?: unknown; left?: unknown; updateNeeded?: unknown; unidentifiedUpdateAt?: unknown; removedDevice?: unknown };
		if (removedDevice && reply.removedDevice === removedDevice) await keys.reportedDashboardRemoval(removedDevice);
		if (this.namesRead !== receivedWhileReading || session !== this.session) return;
		this.namesRead = undefined;
		this.vaultSettings = vaultSettings(reply.settings);this.snapshotDue();
		session.rememberWorkerVersion(typeof reply.worker === "string" && /^\d+\.\d+\.\d+$/.test(reply.worker) ? reply.worker : undefined);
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
		this.offerUpdate(reply);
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
	openSetup(code = ""): void {
		this.setup?.close();
		(this.setup = new SetupModal(this, code)).open();
	}

	onunload(): Promise<void> {
		this.lifetime.abort();this.panel?.close();this.localHistory?.close();this.setup?.close();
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

	private refreshSettingsDefinitions = () => {
		if (!this.lifetime.signal.aborted && this.settingsTab && requireApiVersion("1.13.0")) this.settingsTab.update();
	};

	private setSession(session: Session | null): void {
		this.session?.keys.removeEventListener("membership", this.refreshSettingsDefinitions);
		this.session = session;
		session?.keys.addEventListener("membership", this.refreshSettingsDefinitions);
		this.refreshSettingsDefinitions();
	}

	private stopSession(): Promise<void> {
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
    private async start(host:string,vaultId:string):Promise<Session>{
        const store=new IdbStore(this.identityName(vaultId));
        try{
            let state=await store.get<KeyState>('keys');
            const moving=!state;
            if(moving){
                state=await identityIn('ownsync:'+vaultId);
                if(!state)throw Error('This device has no saved vault identity.');
            }
            const keys=await VaultKeys.open(vaultId,{...this.ports(store,vaultId),load:async()=>state},{
                onAlert:m=>this.alert(m),onProblem:(what,e)=>this.problem(what,e)
            });
            const prefix=this.identityName(vaultId)+':'+hex(keys.me.id);
            const clientDB=new ClientDatabase(prefix);
            // One-time migration: an installation interrupted mid-setup kept its owner code in localStorage.
            const storedCode=this.app.loadLocalStorage("ownsync-owner-code") as string|null;
            if(storedCode!==null){
                this.app.secretStorage.setSecret("ownsync-owner-code",storedCode);
                this.app.saveLocalStorage("ownsync-owner-code",null);
            }
            const ownerCode=this.app.secretStorage.getSecret("ownsync-owner-code")??"";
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
            {attachments:this.attachments,maxBytes:this.settings.maxFileMB*1024*1024});
            const stop=engine.stop.bind(engine);
            const session=Object.assign(engine,{keys,transport:engine.client.connection,stop:async()=>{
                this.banners?.close();this.banners=undefined;this.screens?.close();this.screens=undefined;this.durability(null);
                this.extensions.length=0;this.app.workspace.updateOptions();
                try{await stop()}finally{await store.close()}
            }});
            if(this.lifetime.signal.aborted){await session.stop();throw Error('Session stopped')}
            if(moving){
                try{
                    const reader=loadMoveReader(),files=new Files(this.app);
                    const dir=this.manifest.dir??this.app.vault.configDir+'/plugins/'+this.manifest.id;
                    const moved=await moveScreen(this.app,reader.moveExplanation,folder=>reader.move(this.app,dir,host,vaultId,keys,clientDB,engine.client.codec,
                        folder,p=>files.read(p),m=>new Notice(m,0),async n=>{
                            const record=(await fetchRecords(host,keys.vaultId)).records.find(r=>r.number===n);
                            if(!record)throw Error('Missing membership record.');
                            return record.blob;
                        },this.lifetime.signal),this.lifetime.signal);
                    if(!moved||this.lifetime.signal.aborted)throw Error('Move this vault to resume sync.');
                    await store.commit(new Map([['keys',keys.state]]),[]);
                }catch(e){await session.stop();throw e}
            }
            this.setSession(session);this.screens=new SessionScreens(this.app,session,()=>this.session===session,this.snapshotsOn);
            this.banners=new ClashBanners(this.app,session,()=>this.session===session);
            this.extensions.splice(0,this.extensions.length,session.extension,session.live.extension);
            this.app.workspace.updateOptions();
            try{await session.start(navigator.onLine);this.banners.layout()}catch(e){this.setSession(null);await session.stop();throw e}
            return session;
        }catch(e){await store.close();throw e}
    }
    private warning?:Notice;
    private durability(error:unknown){
        if(error && !this.warning)this.warning=new Notice('Ownsync could not save changes on this device.',0);
        else if(!error){this.warning?.hide();this.warning=undefined}
        this.refreshStatus();
    }
    private statusRead?:{again:boolean};
    private refreshStatus(){
        if(!this.flow)return;
        const keys=this.session?.keys;
        const state:SyncStatusState={connection:this.status==='starting'?'connecting':this.status==='not set up'?'offline':this.status,
            localSaveFailed:!!this.warning,waiting:[],missingFiles:0,unsavedOffers:0,oldDevices:[...this.refusedDevices].map(name=>({name,lastSeenLabel:''})),
            devices:(keys?.state.head?.members??[]).map(m=>({id:hex(m.id),here:true,name:hex(m.id)===hex(keys!.me.id)?this.deviceName+' (this device)':this.deviceNames.get(shortId(m.id))||'Device '+shortId(m.id)}))};
        const running=this.session;
        if(!running||!this.flow.redraw){this.flow.update(state);return}
        if(this.statusRead){this.statusRead.again=true;return}
        const pass=this.statusRead={again:false},panel=this.panel;
        const current=()=>!pass.again&&this.session===running&&this.panel===panel&&this.flow.redraw;
        void (async()=>{
            const offers=await running.typingOffers();
            state.unsavedOffers=offers.length;
            state.waiting=running.localWaiting();
            for(const id of await running.client.itemIds(true)){
                const diskStatus=await running.client.itemStatus(id);
                if(diskStatus==='too large for this device'){
                    const name=running.pathOf(id)||'';
                    if(this.attachments || name.toLowerCase().endsWith('.md') || await running.client.itemKind(id)==='note')
                        state.waiting.push({id,name,reason:diskStatus,sinceLabel:''});
                    if(!current())return;
                    continue;
                }
                const observation=await running.review(id);
                if(observation.missing)state.missingFiles++;
                const reason=await running.client.waitingReason(id,observation.state);
                if(reason)state.waiting.push({id,name:running.pathOf(id)||observation.state.base.path||observation.state.previousPath||id,reason,sinceLabel:''});
                if(!current())return;
            }
            if(current())this.flow.update(state);
        })().catch(()=>{if(current())this.flow.update(undefined)}).finally(()=>{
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

    private async privateCopies(keys:VaultKeys,prefix:string){
        const drafts=new TypingStore(prefix+'-typing',indexedDB,error=>this.durability(error));
        const db=new ClientDatabase(prefix);
        try{
            const rows:PrivateCopy[]=[];
            for(const draft of await drafts.savedCopies()){
                const name=draft.item&&this.session?.pathOf(draft.item);
                rows.push({name:name||'Typing copy',text:draft.text});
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
                const parent=await chooseExportFolder(this.app,this.lifetime.signal);
                if(!parent||this.session!==s)return;
                const adapter=this.app.vault.adapter;
                if(!(adapter instanceof FileSystemAdapter))throw Error('Vault folder unavailable');
                const fs=window.require('fs/promises') as typeof import('fs/promises'),path=window.require('path') as typeof import('path');
                const target=await desktopBackup(fs,path,adapter.getBasePath(),parent),out=await target.begin();
                const db=new ClientDatabase(prefix);
                try{
                    const write=async(name:string,text:string)=>{
                        if(this.session!==s)throw Error('Vault changed during export');
                        const safe=sanitizeExportName(name.split('/').pop()!);
                        const file=crypto.randomUUID()+'/'+(safe.toLowerCase().endsWith('.md')?'Note '+safe:'Note.md');
                        const bytes=new TextEncoder().encode(text);
                        await out.write(file,bytes);
                        if(hex(await sha256(await out.read(file)))!==hex(await sha256(bytes)))throw Error('Export verification failed');
                    };
                    await exportRemovedNotes(this.app,s.keys,db,write);
                    for(const row of await s.savedTypingCopies())await write('Typing copy.md',row.text);
                    if(this.session!==s)throw Error('Vault changed during export');
                    new Notice('Saved unsent notes to '+await out.publish());
                }catch(e){await out.discard();throw e}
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
                const copies=await this.privateCopies(keys,prefix);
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
                // This key requires the device ID; clear it while the identity is still available.
                window.localStorage.removeItem('ownsync-snapshot-day-'+hex(keys.vaultId)+'-'+hex(keys.me.id));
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
			return Array.isArray(raw) ? raw : [];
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
		return STATUS_TEXT[this.status] ?? this.status;
	}

	describe(problems = this.recentProblems): string {
		return [`Ownsync: ${this.statusText}`, ...Array.from(this.refusedDevices, id => this.peerWarning(id)), ...problems.slice(-5)].join("\n");
	}

	/** What a bug report may carry: no vault ID, server, device IDs, keys, or note names. */
	diagnostics(): string {
		const { vault } = this.app, notes = vault.getMarkdownFiles().length;
		const os = deviceOS() || "other";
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
		this.refreshStatus();
		if(status==='synced' && changed){this.banners?.refresh();this.app.secretStorage.setSecret("ownsync-owner-code","");void this.reportNames().catch(()=>{})}
        if (!changed) return; // problems call this again in the same state: tell once per change
		if (status === "update needed") {
			const notice = new Notice(createFragment(f => {
				f.createDiv({text: "Update needed. Update Ownsync on this device to resume syncing."});
				f.createDiv({cls: "ownsync-notice-actions"}).createEl("button", {text: "Update", cls: "mod-cta"})
					.addEventListener("click", () => { openPluginUpdate(); notice.hide(); });
			}), 0);
		}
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
			this.app.saveLocalStorage(this.updateDismissalKey, this.unidentifiedUpdateAt);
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

type OwnsyncSettingRow = Omit<SettingDefinitionRender, "render"> & { render(setting: Setting): void | (() => void) };
type OwnsyncSettingDefinition = OwnsyncSettingRow | (Omit<SettingDefinitionGroup, "items"> & { type: "group"; items: OwnsyncSettingRow[] });

function isSettingVisible(visible: boolean | (() => boolean) | undefined): boolean {
	return typeof visible === "function" ? visible() : visible !== false;
}

export class OwnsyncSettingTab extends PluginSettingTab {
	constructor(app: App, private readonly plugin: OwnsyncPlugin) {
		super(app, plugin);
	}

	private namesAsked = false; // the Worker is asked for device names once per opening of the settings

	hide(): void {
		this.plugin.onStatusChange = null;
		this.namesAsked = false;
	}

	// Both renderers consume these definitions. Indexing them has no side effects.
	getSettingDefinitions(): OwnsyncSettingDefinition[] {
		return this.buildSettingDefinitions(false);
	}

	private buildSettingDefinitions(legacy: boolean): OwnsyncSettingDefinition[] {
		const { plugin } = this;
		const hasKey = () => plugin.hasKey();
		const noKey = () => !hasKey();
		const canRecover = () => hasKey() && !!plugin.session?.keys.state.head;
		const leave = (when: () => boolean) => this.row(
			"Leave this vault",
			"This device stops syncing and forgets the vault's key. Your notes stay here as ordinary files; your other devices keep syncing.",
			setting => { setting.addButton(b => b.setButtonText("Leave").setWarning().onClick(() => this.confirmLeave())); },
			when,
		);
		const recovery = plugin.session?.keys.state.head?.recoveryPub;
		const definitions: OwnsyncSettingDefinition[] = [
			this.row("Set up Ownsync", "Sync this vault between your devices, end-to-end encrypted, through your own Worker.",
				setting => { setting.addButton(b => b.setButtonText("Set up").setCta().onClick(() => plugin.openSetup())); }, noKey),
			this.row("Recover a vault", "Lost every device? Use the recovery kit you saved when you set up the vault.",
				setting => { setting.addButton(b => b.setButtonText("Recover").onClick(() => new RecoverModal(plugin, () => this.redraw()).open())); }, noKey),
			leave(() => noKey() && !!plugin.settings.vaultId),
			this.row("Status", undefined, setting => this.renderStatus(setting), hasKey),
			{ type: "group", heading: "This device", items: [
				this.row("Device name", "How your other devices, and your Worker's dashboard, show this one.",
					setting => { setting.addText(t => t.setPlaceholder(plugin.deviceName).setValue(plugin.settings.deviceName).onChange(v => plugin.setDeviceName(v))); }),
				this.row("Sync attachments", "Images, PDFs and other files. Off: this device syncs notes only, and leaves attachments on your other devices alone.",
					setting => { setting.addToggle(t => t.setValue(plugin.attachments).onChange(async on => { await plugin.setAttachments(on); this.redraw(); })); }),
			] },
			{ type: "group", heading: legacy ? undefined : "Devices", visible: hasKey, items: this.deviceDefinitions(hasKey, legacy) },
			{ type: "group", heading: "History", visible: hasKey, items: [
				this.row("Recently deleted and snapshots", "Browse deleted files from the last 30 days, or inspect daily vault snapshots.", setting => {
					setting.addButton(b => b.setButtonText("Recently deleted").onClick(() => plugin.openDeleted()))
						.addButton(b => b.setButtonText("Vault snapshots").onClick(() => plugin.openSnapshotsModal()));
				}, hasKey),
				this.row("Snapshots and history backup", "Daily vault snapshots and history backups on your Worker are set for the whole vault, in your Worker's dashboard. Every device of this vault follows them.",
					setting => { setting.addButton(b => b.setButtonText("Open dashboard").onClick(async () => openDashboard(plugin, `settings/${hex(await vaultIdOf(plugin.settings.vaultId))}`))); }, hasKey),
			] },
			{ type: "group", heading: "Recovery key", visible: canRecover, items: [
				this.row(recovery ? "Replace the recovery key" : "Set up a recovery key",
					recovery ? "One is set up. Replace it if someone else may have seen it." : "Without one, losing every device loses the vault.",
					setting => { setting.addButton(b => b.setButtonText(recovery ? "Replace" : "Set up").onClick(async () => { await replaceRecovery(plugin); this.redraw(); })); },
					canRecover),
			] },
			{ type: "group", heading: "Advanced", items: [
				this.row("Largest attachment (MB)", "Larger files are reported and not synced. The Worker holds at most about 1 GB in all.",
					setting => this.renderAttachmentLimit(setting), () => plugin.attachments),
				this.row("Add another vault", "Sync a different Obsidian vault through the same Worker. Your dashboard walks you through it.",
					setting => { setting.addButton(b => b.setButtonText("Connect another vault").onClick(() => openDashboard(plugin, "connect"))); }, hasKey),
				this.row("Vault ID", this.vaultIdDescription(), () => {}, hasKey),
				this.row("Copy diagnostics", "A short report for a bug report. It names no vault, Worker, device or note, and you read it before copying.",
					setting => { setting.addButton(b => b.setButtonText("Show").onClick(() => plugin.showDiagnostics())); }, hasKey),
			] },
			{ type: "group", heading: "Leave or delete", visible: hasKey, items: [
				leave(hasKey),
				this.row("Delete this vault from the Worker", "Sync stops on every device, and the Worker's copy is gone for good. The notes on your devices stay.",
					setting => { setting.addButton(b => b.setButtonText("Delete from Worker").setWarning().onClick(() => this.confirmDelete())); },
					() => hasKey() && !!plugin.session),
			] },
		];
		// Obsidian can keep separators for hidden rows in a card. Only give it rows for this state.
		return definitions.filter(item => isSettingVisible(item.visible)).map(item => "type" in item
			? { ...item, items: item.items.filter(row => isSettingVisible(row.visible)) }
			: item);
	}

	private row(name: string, desc: string | undefined, render: (setting: Setting) => void | (() => void),
		visible: () => boolean = () => true, searchable: boolean | (() => boolean) = visible): OwnsyncSettingRow {
		return {
			name, desc, visible, searchable,
			render: setting => {
				setting.settingEl.addClass("ownsync-settings");
				setting.setName(name);
				if (desc !== undefined) setting.setDesc(desc);
				if (visible()) return render(setting);
			},
		};
	}

	display(): void {
		const { containerEl, plugin } = this;
		containerEl.empty();
		containerEl.addClass("ownsync-settings");
		plugin.onStatusChange = null;
		const render = (item: OwnsyncSettingRow) => {
			if (isSettingVisible(item.visible)) item.render(new Setting(containerEl));
		};
		for (const item of this.buildSettingDefinitions(true)) {
			if (!isSettingVisible(item.visible)) continue;
			if ("type" in item) {
				if (item.heading) new Setting(containerEl).setName(item.heading).setHeading();
				for (const row of item.items) render(row);
			} else render(item);
		}
	}

	private redraw(): void {
		if (requireApiVersion("1.13.0")) this.update();
		else this.display();
	}

	private renderStatus(status: Setting): () => void {
		const { plugin } = this;
		const showStatus = () => {
			status.setDesc(`${plugin.describe(plugin.problems)}\nWorker: ${plugin.settings.host}`);
			status.controlEl.empty();
			if (plugin.status === "update needed") status.addButton(b => b.setButtonText("Update").setCta().onClick(() => { openPluginUpdate(); }));
			if(plugin.status==="removed")status.addButton(b=>b.setButtonText(Platform.isDesktopApp?"Save unsent notes":"Unsaved typing").onClick(()=>plugin.removedOptions()));
			if (plugin.startupFailed) status.addButton(b => b.setButtonText("Retry sync").onClick(() => plugin.retryStartup()));
			if (plugin.problems.length) status.addButton(b => b.setButtonText("Clear problems").onClick(() => { plugin.clearProblems(); showStatus(); }));
			if (STUCK.includes(plugin.status)) status.addButton(b => b.setButtonText("Leave this vault").setWarning().onClick(() => this.confirmLeave()));
		};
		showStatus();
		plugin.onStatusChange = showStatus;
		return () => { if (plugin.onStatusChange === showStatus) plugin.onStatusChange = null; };
	}

	private async confirmLeave() {
		const target = this.plugin.vaultTarget();
		const modal = new Modal(this.app);
		modal.titleEl.setText("Leave this vault?");
        const legacy=await this.plugin.legacyLeave(target.vaultId).catch(e=>{say(String(e));return 'failed'});
        if(legacy==='failed')return;
        if(legacy==='unfinished'){modal.contentEl.createEl('p',{text:UNFINISHED_MOVE});modal.open();return}
        if(legacy==='other')modal.contentEl.createEl('p',{text:OTHER_IDENTITY});
		modal.contentEl.createEl("p", { text: "This device stops syncing and forgets the vault's key. To sync it again, add it from another device. If this is your only device, the copy on your Worker can no longer be opened." });
		modal.contentEl.createEl("p", { text: "Giving this device away? Remove it from another device instead." });
		const buttons = modal.contentEl.createDiv({ cls: "modal-button-container" });
		buttons.createEl("button", { text: "Cancel" }).addEventListener("click", () => modal.close());
		buttons.createEl("button", { text: "Leave", cls: "mod-warning" }).addEventListener("click", () => {
			modal.close();
			void this.plugin.leave(target).catch((err: unknown) => {
				say(`Ownsync: couldn't leave the vault: ${err instanceof Error ? err.message : String(err)}`, 10000);
			}).then(() => this.redraw());
		});
		modal.open();
	}

	private renderAttachmentLimit(setting: Setting): void {
		const { plugin } = this;
		let mb = String(plugin.settings.maxFileMB);
		setting.addText(t => { t.inputEl.addClass("ownsync-narrow"); t.setValue(mb).onChange(v => { mb = v.trim(); }); })
			.addButton(b => b.setButtonText("Save").onClick(async () => {
				const n = Number(mb);
				if (!(n > 0) || n > MAX_MARK) return void say(`Enter a number between 1 and ${MAX_MARK} MB.`);
				const increased = n > plugin.settings.maxFileMB;
				plugin.settings.maxFileMB = n;
				await plugin.saveData(plugin.settings);
				await plugin.restart();
				if (increased) await plugin.session?.client.retrySizePaused();
				this.redraw();
			}));
	}

	private vaultIdDescription(): string {
		const { plugin } = this;
		const keys = plugin.session?.keys, short = keys ? shortId(keys.vaultId) : "";
		return short ? `${plugin.settings.vaultId}\nOn the Worker and its dashboard: ${short}` : plugin.settings.vaultId;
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
			).then(() => this.redraw());
		});
		modal.open();
	}

	private deviceDefinitions(hasKey: () => boolean, legacy: boolean): OwnsyncSettingRow[] {
		const { plugin } = this;
		const keys = plugin.session?.keys, head = keys?.state.head;
		const rows = [
			this.row(legacy ? "Devices" : "", "Who paired each device, and when, is what the pairing device reported; it isn't verified. A stolen device can pair others until you remove it.", setting => {
				if (legacy) setting.setHeading();
				if (!keys || !head || this.namesAsked) return;
				this.namesAsked = true;
				void plugin.refreshNames().then(changed => { if (changed && legacy) this.display(); });
			}, hasKey, false),
		];
		if (keys && head) {
			const me = hex(keys.me.id);
			const label = (id: Uint8Array) => { const short = shortId(id), given = plugin.deviceNames.get(short); return given ? `${given} (${short})` : short; };
			const name = (id: Uint8Array) => hex(id) === me ? "this device" : label(id);
			for (const m of head.members) {
				const left = plugin.leftDevices.has(shortId(m.id)) ? "Left this vault. " : "";
				const paired = `Paired ${new Date(m.pairedAt).toLocaleString()} by ${hex(m.pairedBy) === hex(m.id) ? "itself" : name(m.pairedBy)}.`;
				const own = hex(m.id) === me;
				rows.push(this.row(`${label(m.id)}${own ? " (this device)" : ""}`, left + paired, setting => {
					if (!own) setting.addButton(b => b.setButtonText("Remove").onClick(async () => { await removeEngineDevice(plugin, m.id); this.redraw(); }));
				}, hasKey));
			}
		}
		rows.push(
			this.row("Add a device", "Your phone, tablet or another computer. Anyone you add can read and change every note.",
				setting => { setting.addButton(b => b.setButtonText("Add a device").setCta().onClick(() => void showPairingCode(plugin))); }, hasKey),
			this.row("Dashboard", "When each device last synced, conflicts, and how much of Cloudflare's free plan you use. Sign in with your passkey.",
				setting => { setting.addButton(b => b.setButtonText("Open dashboard").onClick(() => openDashboard(plugin))); }, hasKey),
		);
		return rows;
	}
}
