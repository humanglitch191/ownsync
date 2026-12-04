// Stand-ins for Obsidian classes evaluated while loading the plugin.
exports.Plugin = class {};
exports.PluginSettingTab = class {};
exports.Component = class {};
exports.Modal = class {
	buttons = new Map();
	contentEl = {
		prepend() {},
		createEl() {},
		createDiv: () => ({ createEl: (_tag, {text}) => {
			const button = {};
			this.buttons.set(text, button);
			return button;
		} }),
	};
	open() { exports.onModal?.(this); }
	close() { this.onClose(); }
};
exports.Platform = { isDesktopApp: true };
exports.Notice = class { hide() {} };

exports.requireApiVersion = () => false;
exports.setIcon = () => {};
exports.requestUrl = async () => { throw Error("Unexpected request"); };

exports.Setting = class {
	constructor(container) {
		container.rows.push(this);
		this.buttons = [];
		this.settingEl = { addClass() {} };
		this.controlEl = { empty: () => { this.buttons = []; } };
	}
	setName(name) { this.name = name; return this; }
	setDesc(desc) { this.desc = desc; return this; }
	setHeading() { this.heading = true; return this; }
	addButton(configure) {
		const row = this;
		configure({
			setButtonText(text) { row.buttons.push(text); return this; },
			setCta() { return this; },
			setDestructive() { return this; },
			buttonEl: { addClass() {} },
			onClick() { return this; },
		});
		return this;
	}
	addText(configure) {
		configure({
			inputEl: { addClass() {} },
			setValue() { return this; },
			setPlaceholder() { return this; },
			onChange() { return this; },
		});
		return this;
	}
	addToggle(configure) {
		configure({
			setValue() { return this; },
			onChange: change => { this.change = change; },
		});
		return this;
	}
};
