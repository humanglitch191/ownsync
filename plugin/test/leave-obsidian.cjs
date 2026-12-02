// Stand-ins for Obsidian classes evaluated while loading the plugin.
exports.Plugin = class {};
exports.PluginSettingTab = class {};
exports.Component = class {};
exports.Modal = class {};
exports.Platform = { isDesktopApp: true };
exports.Notice = class { hide() {} };
