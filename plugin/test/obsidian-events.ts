// The npm package contains declarations only. These tests exercise the plugin's
// actual lifecycle and vault callbacks with Obsidian's on/offref event contract.
export class Events {
	refs = new Set<{ name: string; callback: (...args: any[]) => void }>();
	on(name: string, callback: (...args: any[]) => void) {
		const ref = {name, callback};
		this.refs.add(ref);
		return ref;
	}
	offref(ref: ReturnType<Events["on"]>) { this.refs.delete(ref); }
	trigger(name: string, ...args: any[]) {
		for (const ref of this.refs) if (ref.name === name) ref.callback(...args);
	}
}
export class Plugin {
	constructor(public app: unknown, public manifest: unknown) {}
	async saveData() {}
}
export class Modal {}
export class PluginSettingTab {}
export class Setting {
	name = "";
	description = "";
	buttons: string[] = [];
	constructor(container: Setting[]) { container.push(this); }
	setName(name: string) { this.name = name; return this; }
	setDesc(description: string) { this.description = description; return this; }
	setHeading() { return this; }
	addButton(configure: (button: { setButtonText(text: string): unknown; setCta(): unknown; onClick(): unknown }) => unknown) {
		const button = { setButtonText: (text: string) => { this.buttons.push(text); return button; }, setCta: () => button, onClick: () => button };
		configure(button);
		return this;
	}
}
export class TFile {
	constructor(public path: string) {}
	extension = "md";
	stat = {size: 1, mtime: 1};
}
export class TFolder {}
export class MarkdownView {}
export const normalizePath = (path: string) => path;
export const Platform = {};
export const debounce = (callback: () => void) => Object.assign(callback, {cancel() {}});
export async function requestUrl(_request: unknown) { return {status: 200}; }
export function setIcon() {}
export class Notice {
	static shown: unknown[] = [];
	constructor(message: unknown) { Notice.shown.push(message); }
	hide() {}
}
