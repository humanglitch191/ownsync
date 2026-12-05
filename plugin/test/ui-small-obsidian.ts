export class FakeEl {
	static active: FakeEl | null = null;
	children: FakeEl[] = [];
	parent?: FakeEl;
	classes: string[] = [];
	attrs: Record<string, string> = {};
	text = "";
	value = "";
	readOnly = false;
	selectionStart = 0;
	selectionEnd = 0;
	disabled = false;
	focused = false;
	onclick?: (e?: { detail?: number }) => void;
	ontoggle?: () => void;
	open = false;
	ownerDocument = { get activeElement() { return FakeEl.active; } };
	constructor(readonly tag: string, opts?: { text?: string; attr?: Record<string, string>; cls?: string }) {
		if (opts?.text !== undefined) this.text = opts.text;
		if (opts?.attr) this.attrs = { ...opts.attr };
		if (opts?.cls) this.classes.push(...opts.cls.split(/\s+/).filter(Boolean));
	}
	get hidden() { return "hidden" in this.attrs; }
	set hidden(v: boolean) { if (v) this.attrs.hidden = ""; else delete this.attrs.hidden; }
	createEl(tag: string, opts?: { text?: string; attr?: Record<string, string>; cls?: string }) {
		const el = new FakeEl(tag, opts);
		el.ownerDocument = this.ownerDocument;
		this.append(el);
		return el;
	}
	createDiv(opts?: { text?: string; attr?: Record<string, string>; cls?: string }) { return this.createEl("div", opts); }
	createSpan(opts?: { text?: string; cls?: string }) { return this.createEl("span", opts); }
	contains(el: FakeEl | null) { return !!el && this.all().includes(el); }
	empty() { if (this.contains(FakeEl.active)) FakeEl.active = null; this.children = []; this.text = ""; }
	addClass(...cls: string[]) { this.classes.push(...cls); }
	removeClass(cls: string) { this.classes = this.classes.filter(name => name !== cls); }
	querySelector(selector: string) {
		return this.children.find(child => child.classes.includes(selector.replace(":scope > .", "")));
	}
	setText(text: string) { this.text = text; }
	append(...nodes: FakeEl[]) {
		for (const node of nodes) { node.parent = this; this.children.push(node); }
	}
	before(node: FakeEl) {
		const parent = this.parent;
		if (!parent) return;
		node.remove();
		node.parent = parent;
		parent.children.splice(parent.children.indexOf(this), 0, node);
	}
	remove() {
		if (!this.parent) return;
		this.parent.children = this.parent.children.filter(child => child !== this);
		this.parent = undefined;
	}
	focus() { this.focused = true; FakeEl.active = this; }
	select() { this.selectionStart = 0; this.selectionEnd = this.value.length; }
	setAttribute(k: string, v: string) { this.attrs[k] = v; }
	addEventListener(type: string, fn: () => void) {
		if (type === "click") this.onclick = fn;
		if (type === "toggle") this.ontoggle = fn;
	}
	all(): FakeEl[] { return [this, ...this.children.flatMap(c => c.all())]; }
}

export class Modal {
	titleEl = new FakeEl("div");
	contentEl = new FakeEl("div");
	constructor(public app: unknown) {}
	open() { this.onOpen(); }
	close() { this.onClose(); }
	onOpen() {}
	onClose() {}
}

class FakeButton {
	buttonEl = new FakeEl("button");
	constructor(parent: FakeEl) { parent.children.push(this.buttonEl); }
	setButtonText(text: string) { this.buttonEl.text = text; return this; }
	setDisabled(disabled: boolean) { this.buttonEl.disabled = disabled; return this; }
	onClick(fn: (e: { detail: number }) => void) {
		this.buttonEl.onclick = fn as (e?: { detail?: number }) => void;
		return this;
	}
	setCta() { this.buttonEl.addClass("mod-cta"); return this; }
	setDestructive() { this.buttonEl.addClass("mod-destructive"); return this; }
}

export class Setting {
	settingEl: FakeEl;
	nameEl: FakeEl;
	descEl: FakeEl;
	controlEl: FakeEl;
	constructor(containerEl: FakeEl) {
		this.settingEl = containerEl.createEl("div", { cls: "setting-item" });
		const info = this.settingEl.createEl("div", { cls: "setting-item-info" });
		this.nameEl = info.createEl("div", { cls: "setting-item-name" });
		this.descEl = info.createEl("div", { cls: "setting-item-description" });
		this.controlEl = this.settingEl.createEl("div", { cls: "setting-item-control" });
	}
	setName(name: string) { this.nameEl.setText(name); return this; }
	setDesc(desc: string) { this.descEl.setText(desc); return this; }
	setHeading() { this.settingEl.addClass("setting-item-heading"); return this; }
	addButton(cb: (b: FakeButton) => void) { cb(new FakeButton(this.controlEl)); return this; }
}

export function setIcon(parent: FakeEl, iconId: string) {
	parent.setAttribute("data-icon", iconId);
}

export const Platform = { isDesktopApp: false };

export function requireApiVersion() { return false; }

export class Notice {
	static shown: string[] = [];
	constructor(message: string) { Notice.shown.push(message); }
	hide() {}
}
