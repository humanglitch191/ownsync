import {type App, Modal, Platform, PluginSettingTab, Setting, requireApiVersion} from 'obsidian';
import {say} from '../notice';
import {destructiveButton} from '../ui/listModal';
import {hex} from '../../../protocol/ownsync';
import {shortId,vaultIdOf} from '../keys';
import {RecoverModal,removeEngineDevice,replaceRecovery} from '../devices';
import {showPairingCode} from '../pairing';
import {openDashboard} from '../setup';
import {MAX_MARK} from '../../../server/src/wire';
import {UNFINISHED_MOVE,OTHER_IDENTITY,openPluginUpdate,STUCK} from './main';
import type OwnsyncPlugin from './main';

type SettingVisibility = boolean | (() => boolean);

type OwnsyncSettingRow = {
	name: string;
	desc?: string;
	visible?: SettingVisibility;
	searchable?: SettingVisibility;
	render(setting: Setting): void | (() => void);
};

type OwnsyncSettingDefinition = OwnsyncSettingRow | {
	type: "group";
	heading?: string;
	visible?: SettingVisibility;
	items: OwnsyncSettingRow[];
};

function isSettingVisible(visible: SettingVisibility | undefined): boolean {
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
			setting => { setting.addButton(b => destructiveButton(b.setButtonText("Leave")).onClick(() => this.confirmLeave())); },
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
					setting => { setting.addButton(b => destructiveButton(b.setButtonText("Delete from Worker")).onClick(() => this.confirmDelete())); },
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
		this.renderLegacy();
	}

	private renderLegacy(): void {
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
		else this.renderLegacy();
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
			if (STUCK.includes(plugin.status)) status.addButton(b => destructiveButton(b.setButtonText("Leave this vault")).onClick(() => this.confirmLeave()));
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
				void plugin.refreshNames().then(changed => { if (changed && legacy) this.renderLegacy(); });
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
