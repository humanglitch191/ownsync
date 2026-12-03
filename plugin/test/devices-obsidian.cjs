exports.MarkdownView = class {
	constructor(file, editor) {
		if (file !== undefined) this.file = file;
		this.editor = editor;
	}
};
exports.Modal = class {};
exports.Notice = class { hide() {} };
exports.Platform = { isMobile: false, isDesktopApp: true };
exports.Plugin = class {};
exports.PluginSettingTab = class {};
exports.Component = class {};
exports.Setting = class {};
exports.requireApiVersion = () => false;
