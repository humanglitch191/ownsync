import { Modal, Setting, requireApiVersion, type App, type ButtonComponent } from "obsidian";
import { LOAD_FAILED, OFFLINE, isOfflineError, shown, type Action, type Flow, type List } from "./flow";
import { selectableText } from "./selectableText";
export { shown };

export function destructiveButton(button: ButtonComponent): ButtonComponent {
	if (requireApiVersion("1.13.0")) {
		button.setDestructive();
		return button.setCta();
	}
	button.buttonEl.addClass("mod-warning");
	return button;
}

export interface Tab<T = unknown> {
	label: string;
	list: () => List<T>;
}

export function emptyBody(bodyEl: HTMLElement, draw: () => void) {
	const doc = bodyEl.ownerDocument;
	const had = !!doc && bodyEl.contains(doc.activeElement);
	bodyEl.empty();
	draw();
	if (had && doc && !bodyEl.contains(doc.activeElement)) {
		bodyEl.setAttribute("tabindex", "-1");
		bodyEl.focus();
	}
}

export function actionButton<T>(
	setting: Setting,
	flow: Flow<T>,
	action: Action<T>,
	items: readonly T[],
) {
	if (action.when && !action.when(items)) return;
	setting.addButton(b => {
		b.setButtonText(action.label(items)).setDisabled(flow.busy).onClick(e => {
			if ((e?.detail ?? 0) > 1) return;
			void flow.press(action, items);
		});
		if (action.kind === "primary") b.setCta();
		if (action.kind === "danger") destructiveButton(b);
	});
}

export abstract class FlowModal<F extends { busy: boolean; redraw?: () => void; close(): void }> extends Modal {
	constructor(app: App, protected readonly flow: F) {
		super(app);
	}

	protected abstract draw(status: HTMLElement, body: HTMLElement): void;

	protected mount() {
		this.contentEl.empty();
		const status = this.contentEl.createEl("p", { attr: { role: "status" }, cls: "ownsync-status" });
		const body = this.contentEl.createDiv();
		this.flow.redraw = () => this.draw(status, body);
		return this.flow.redraw;
	}

	onClose() {
		this.flow.close();
	}

	protected button(row: Setting, label: string, run: () => void) {
		row.addButton(b => b.setButtonText(label).setDisabled(this.flow.busy).onClick(run));
	}
}

export class ListModal<T> extends FlowModal<Flow<T>> {
	constructor(app: App, flow: Flow<T>, private readonly tabs?: readonly Tab<T>[]) {
		super(app, flow);
	}

	onOpen() {
		this.contentEl.addClass("ownsync-list");
		const draw = this.mount();
		if (this.flow.busy) draw();
		else void this.flow.refresh();
	}

	protected draw(status: HTMLElement, bodyEl: HTMLElement) {
		const { flow, tabs } = this, { list, items, asking } = flow;
		this.titleEl.setText(list.title);
		status.setText(flow.busy ? "Working…" : flow.loading ? "Loading…" : flow.message);
		emptyBody(bodyEl, () => {
			if (tabs?.length && !asking) {
				const bar = new Setting(bodyEl);
				for (const t of tabs) this.button(bar, t.label, () => void flow.setList(t.list()));
			}
			if (list.back && !asking) {
				this.button(new Setting(bodyEl), "Back", () => void flow.setList(list.back!() as List<T>));
			}
			if (asking) {
				const setting = new Setting(bodyEl).setName(shown(asking.action.ask!(asking.items)));
				setting.addButton(b => {
					b.setButtonText("Cancel").setDisabled(flow.busy).onClick(() => flow.cancel());
					b.buttonEl.focus();
				});
				actionButton(setting, flow, asking.action, asking.items);
				return;
			}
			if (!items.length && !flow.loading && !flow.loadFailed) {
				bodyEl.createEl("p", { text: list.empty, cls: "setting-item-description" });
			} else if (items.length && list.all) {
				const setting = new Setting(bodyEl);
				for (const action of list.all) actionButton(setting, flow, action, items);
			}
			for (const item of items) {
				const setting = new Setting(bodyEl)
					.setName(shown(list.name(item)))
					.setDesc(shown(list.detail(item)));
				setting.settingEl.addClass("ownsync-row");
				if (list.open) {
					this.button(setting, list.open.label, () => void flow.setList(list.open!.list(item) as List<T>));
				}
				for (const action of list.each) actionButton(setting, flow, action, [item]);
				if (list.preview) {
					const d = bodyEl.createEl("details");
					d.createEl("summary", { text: list.selectablePreview ? "Show text to copy" : "Show the text" });
					const preview = list.selectablePreview
						? d.createDiv()
						: d.createEl("pre", { cls: "ownsync-shown", attr: { dir: "auto" } });
					let load = 0;
					d.addEventListener("toggle", () => {
						const request = ++load;
						preview.empty();
						if (!d.open) return;
						preview.setText("Loading…");
						void list.preview!(item).then(
							txt => {
								if (!d.open || request !== load) return;
								preview.empty();
								if (list.selectablePreview && txt !== undefined) selectableText(preview, shown(list.name(item)), txt);
								else preview.setText(txt ?? "No text preview.");
							},
							e => {
								if (d.open && request === load) preview.setText(isOfflineError(e) ? OFFLINE : LOAD_FAILED);
							},
						);
					});
				}
			}
			if (flow.next !== undefined && !flow.loading) {
				this.button(new Setting(bodyEl), "Load more", () => void flow.refresh(flow.next));
			}
		});
	}
}
