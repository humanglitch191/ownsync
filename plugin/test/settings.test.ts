import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { setImmediate as tick } from "node:timers/promises";
import { createJiti } from "jiti";
import { shortId } from "../src/keys";

const stub = fileURLToPath(new URL("./leave-obsidian.cjs", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { obsidian: stub, "ownsync:move-reader": stub }, tryNative: false });
const { default: Ownsync, OwnsyncSettingTab } = jiti("../src/app/main.ts") as typeof import("../src/app/main.ts");
type Plugin = InstanceType<typeof import("../src/app/main.ts").default>;
type Row = { name: string; desc?: string; heading?: boolean; buttons: string[]; change?(on: boolean): Promise<void> };

test("a replacement session discovers the Worker inside the names throttle", async t => {
	const obsidian = jiti(stub) as Pick<typeof import("obsidian"), "requestUrl">;
	const replies: ((worker?: string) => void)[] = [];
	const requests = t.mock.method(obsidian, "requestUrl", () =>
		new Promise(resolve => replies.push(worker => resolve({ status: 200, json: { worker } }))));
	const plugin = new Ownsync({} as never, {} as never);
	Object.assign(plugin, {
		app: { vault: { getName: () => "Notes" }, secretStorage: { setSecret() {} } },
		ribbonEl: { setAttribute() {} },
		manifest: { version: "0.2.13" },
	});
	const target = { host: "https://worker.example", vaultId: "0123456789abcdef0123456789abcdef" };
	Object.assign(plugin.settings, target);
	const session = () => {
		const versions: (string | undefined)[] = [];
		const keys = Object.assign(new EventTarget(), {
			vaultId: new Uint8Array(16), me: { id: new Uint8Array(16) }, state: {}, token: async () => new Uint8Array(32),
		});
		return {
			versions,
			value: { target, keys, rememberWorkerVersion: (worker?: string) => versions.push(worker) } as unknown as NonNullable<Plugin["session"]>,
		};
	};
	const first = session(), replacement = session();
	plugin["setSession"](first.value);
	plugin["setStatus"]("synced");
	await tick();
	replies[0]!("0.2.13");
	await tick();
	assert.deepEqual(first.versions, ["0.2.13"]);

	plugin["setStatus"]("offline");
	plugin["setStatus"]("synced");
	await tick();
	assert.equal(requests.mock.callCount(), 1, "socket reconnect reused the names reply");

	plugin["setSession"](null);
	plugin["setStatus"]("starting");
	plugin["setSession"](replacement.value);
	plugin["setStatus"]("synced");
	await tick();
	assert.equal(requests.mock.callCount(), 2, "replacement must discover the Worker even with an identical names report");
	replies[1]!("0.2.13");
	await tick();
	assert.deepEqual(replacement.versions, ["0.2.13"]);

	plugin.settings.deviceName = "Renamed";
	const pending = plugin.reportNames();
	await tick();
	const next = session();
	plugin["setSession"](next.value);
	const fresh = plugin.reportNames();
	await tick();
	assert.equal(requests.mock.callCount(), 4);
	replies[2]!("9.0.0");
	await pending;
	assert.deepEqual(replacement.versions, ["0.2.13"], "reply from the old session was discarded");
	replies[3]!();
	await fresh;
	assert.deepEqual(next.versions, [undefined]);

	plugin.settings.deviceName = "Renamed again";
	plugin.settings.host = "https://different.example";
	await plugin.reportNames();
	assert.equal(requests.mock.callCount(), 4, "old session keys must stay on their Worker");
	plugin.settings.host = target.host;
	plugin.settings.vaultId = "fedcba9876543210fedcba9876543210";
	await plugin.reportNames();
	assert.equal(requests.mock.callCount(), 4, "settings for a different vault must not use the old session");
});

test("names apply the Worker version, vault settings and device changes when update storage throws", async t => {
	const obsidian = jiti(stub) as Pick<typeof import("obsidian"), "requestUrl">;
	const reportedAt = Date.now();
	t.mock.method(obsidian, "requestUrl", async () => ({
		status: 200, json: {
			worker: "0.2.13", settings: { snapshots: false, historyBackup: false },
			names: { AAAAAAAA: "Phone" }, left: ["BBBBBBBB"],
			unidentifiedUpdateAt: reportedAt, updateNeeded: ["AAAAAAAA", "BBBBBBBB"],
		},
	}));
	const storageUnavailable = () => { throw Error("Local storage unavailable"); };
	const loadLocalStorage = t.mock.fn(storageUnavailable);
	const saveLocalStorage = t.mock.fn(storageUnavailable);
	const plugin = new Ownsync({} as never, {} as never);
	Object.assign(plugin, {
		app: { vault: { getName: () => "Notes" }, loadLocalStorage, saveLocalStorage },
		ribbonEl: { setAttribute() {} },
		manifest: { version: "0.2.13" },
	});
	const target = { host: "https://worker.example", vaultId: "0123456789abcdef0123456789abcdef" };
	Object.assign(plugin.settings, target);
	plugin.status = "synced";
	const rememberWorkerVersion = t.mock.fn();
	plugin.session = {
		target, rememberWorkerVersion,
		keys: { vaultId: new Uint8Array(16), me: { id: new Uint8Array(16) }, state: {}, token: async () => new Uint8Array(32) },
	} as unknown as NonNullable<Plugin["session"]>;

	await plugin.reportNames();
	assert.deepEqual(rememberWorkerVersion.mock.calls.map(call => call.arguments), [["0.2.13"]]);
	assert.deepEqual(plugin["vaultSettings"], { snapshots: false, historyBackup: false });
	assert.deepEqual([...plugin.deviceNames], [["AAAAAAAA", "Phone"]]);
	assert.deepEqual([...plugin.leftDevices], ["BBBBBBBB"]);
	assert.deepEqual([...plugin["refusedDevices"]], ["AAAAAAAA"]);
	assert.equal(plugin["unidentifiedUpdateAt"], reportedAt);
	assert.equal(loadLocalStorage.mock.callCount(), 2);
	assert.equal(saveLocalStorage.mock.callCount(), 1);
	plugin.clearProblems();
	assert.deepEqual(plugin.problems, []);
});

function setup(actions: { hasKey?: boolean; vaultId?: string; attachments?: boolean; members?: boolean; recovery?: boolean } = {}) {
	const me = new Uint8Array(16).fill(1), other = new Uint8Array(16).fill(2), left = new Uint8Array(16).fill(3);
	const members = [
		{ id: me, pairedBy: me, pairedAt: 0 },
		{ id: other, pairedBy: me, pairedAt: 0 },
		{ id: left, pairedBy: other, pairedAt: 0 },
	];
	let refreshes = 0;
	const plugin = {
		onStatusChange: null as Plugin["onStatusChange"],
		settings: { vaultId: actions.vaultId ?? "", maxFileMB: 20, deviceName: "Laptop", host: "https://worker.example" },
		hasKey: () => !!actions.hasKey,
		attachments: actions.attachments ?? true,
		setAttachments: async (on: boolean) => { plugin.attachments = on; },
		deviceName: "Laptop", deviceNames: new Map([[shortId(me), "Laptop"], [shortId(other), "Phone"]]),
		leftDevices: new Set([shortId(left)]),
		session: actions.members ? { keys: { vaultId: me, me: { id: me }, state: { head: { members, recoveryPub: actions.recovery ? me : null } } } } : null,
		status: "synced", problems: [], describe: () => "Up to date",
		refreshNames: async () => { refreshes++; return false; },
	};
	const tab = new OwnsyncSettingTab({} as never, plugin as unknown as Plugin);
	const rows: Row[] = [];
	Object.assign(tab, { containerEl: { rows, empty: () => { rows.length = 0; }, addClass() {} } });
	return { tab, rows, plugin, refreshes: () => refreshes };
}

function visible(value: boolean | (() => boolean) | undefined) {
	return typeof value === "function" ? value() : value !== false;
}

const thisDevice = ["This device", "Device name", "Sync attachments"];
const advanced = ["Advanced", "Largest attachment (MB)"];
const connected = ["Add a device", "Dashboard", "History", "Recently deleted and snapshots", "Snapshots and history backup"];
const vault = ["Add another vault", "Vault ID", "Diagnostics", "Leave or delete", "Leave this vault"];
const setupRows = ["Set up Ownsync", "Recover a vault"];
const devices = ["Laptop (01010101) (this device)", "Phone (02020202)", "03030303"];

const cases: [string, Parameters<typeof setup>[0], string[]][] = [
	["no key", {}, [...setupRows, ...thisDevice, ...advanced]],
	["no key with a vault ID and attachments off", { vaultId: "old", attachments: false },
		[...setupRows, "Leave this vault", ...thisDevice, "Advanced"]],
	["key while the session starts", { hasKey: true }, ["Status", ...thisDevice, "Devices", ...connected, ...advanced, ...vault]],
	["key and session with devices", { hasKey: true, members: true }, [
		"Status", ...thisDevice, "Devices", ...devices, ...connected, "Recovery key", "Set up a recovery key",
		...advanced, ...vault, "Delete this vault from the Worker",
	]],
	["key and session with recovery and attachments off", { hasKey: true, members: true, recovery: true, attachments: false }, [
		"Status", ...thisDevice, "Devices", ...devices, ...connected, "Recovery key", "Replace the recovery key",
		"Advanced", ...vault, "Delete this vault from the Worker",
	]],
];

for (const [state, options, expected] of cases) {
	test("settings definitions and fallback preserve the row order with " + state, () => {
		const { tab, rows, refreshes } = setup(options);
		const names: string[] = [];
		for (const item of tab.getSettingDefinitions()) {
			const group = "type" in item;
			if (group && item.heading && visible(item.visible)) names.push(item.heading);
			for (const row of group ? item.items : [item]) {
				if (row.name === "") {
					assert.ok(group && item.heading === "Devices");
					assert.match(row.desc as string, /A stolen device can pair others until you remove it\./);
					assert.equal(row.searchable, false);
					continue;
				}
				assert.equal(visible(row.searchable), visible(row.visible), row.name);
				if (visible(item.visible) && visible(row.visible)) names.push(row.name);
			}
		}
		assert.deepEqual(names, expected);
		assert.equal(refreshes(), 0, "search indexing must not fetch device names");
		tab.display();
		assert.deepEqual(rows.map(row => row.name), expected);
		if (options?.members) {
			const heading = rows.find(row => row.name === "Devices");
			assert.equal(heading?.heading, true);
			assert.match(heading?.desc ?? "", /A stolen device can pair others until you remove it\./);
			assert.deepEqual(rows.find(row => row.name === devices[0])?.buttons, []);
			assert.deepEqual(rows.find(row => row.name === devices[1])?.buttons, ["Remove"]);
			assert.match(rows.find(row => row.name === devices[2])?.desc ?? "", /^Left this vault\. Paired .* by Phone \(02020202\)\.$/);
		}
		assert.equal(refreshes(), options?.members ? 1 : 0);
		tab.display();
		assert.equal(refreshes(), options?.members ? 1 : 0, "refresh once per opening");
		tab.hide();
		tab.display();
		assert.equal(refreshes(), options?.members ? 2 : 0);
	});
}

test("attachment toggle runs its handler and redraws the legacy tab", async t => {
	const { tab, rows } = setup();
	const display = t.mock.method(tab, "display");
	tab.display();
	const change = rows.find(row => row.name === "Sync attachments")?.change;
	assert.ok(change);
	await change(false);
	assert.deepEqual(rows.map(row => row.name), [...setupRows, ...thisDevice, "Advanced"]);
	assert.equal(display.mock.callCount(), 1);
});

test("a changed names reply redraws an open legacy tab and leaves a closed tab cleaned up", async t => {
	const { tab, rows, plugin } = setup({ hasKey: true, members: true });
	const replies: ((changed: boolean) => void)[] = [];
	const refresh = t.mock.method(plugin, "refreshNames", () =>
		new Promise<boolean>(resolve => replies.push(resolve)));
	const display = t.mock.method(tab, "display");

	tab.display();
	assert.ok(rows.some(row => row.name === "Phone (02020202)"));
	plugin.deviceNames.set("02020202", "Tablet");
	replies[0]!(true);
	await tick();
	assert.ok(rows.some(row => row.name === "Tablet (02020202)"));
	assert.match(rows.find(row => row.name === devices[2])?.desc ?? "", /by Tablet \(02020202\)/);
	assert.equal(display.mock.callCount(), 1);
	assert.equal(refresh.mock.callCount(), 1);

	tab.hide();
	tab.display();
	tab.hide();
	replies[1]!(true);
	await tick();
	assert.equal(plugin.onStatusChange, null);
	assert.equal(refresh.mock.callCount(), 2);
});

test("attachment toggle uses update for the 1.13 declarative tab", async t => {
	const obsidian = jiti(stub) as typeof import("obsidian");
	const api = t.mock.method(obsidian, "requireApiVersion", (version: string) => version === "1.13.0");
	const { tab, rows } = setup();
	tab.display = () => assert.fail("the legacy renderer should not run for a declarative redraw");
	const device = tab.getSettingDefinitions().find(item => "type" in item && item.heading === "This device");
	assert.ok(device && "type" in device);
	for (const row of device.items) row.render(new obsidian.Setting({ rows } as never));
	const change = rows.find(row => row.name === "Sync attachments")?.change;
	assert.ok(change);
	let updates = 0;
	tab.update = () => {
		updates++;
		const advanced = tab.getSettingDefinitions().find(item => "type" in item && item.heading === "Advanced");
		assert.ok(advanced && "type" in advanced);
		assert.equal(advanced.items.filter(row => visible(row.visible)).length, 0);
	};
	await change(false);
	assert.equal(api.mock.callCount(), 1);
	assert.equal(updates, 1);
});

test("cached declarative settings follow setup, session changes and membership", async t => {
	const obsidian = jiti(stub) as { requireApiVersion(version: string): boolean };
	t.mock.method(obsidian, "requireApiVersion", (version: string) => version === "1.13.0");
	const plugin = new Ownsync({} as never, {} as never);
	const tab = new OwnsyncSettingTab({} as never, plugin);
	plugin["settingsTab"] = tab;
	let hasRing = false;
	Object.assign(plugin, {
		app: { secretStorage: { getSecret: () => hasRing ? "ring" : "" } },
		saveData: async () => {},
		restartSession: async () => {},
		refreshNames: async () => false,
	});
	type Definition = ReturnType<typeof tab.getSettingDefinitions>[number];
	let cached = tab.getSettingDefinitions();
	tab.update = () => { cached = tab.getSettingDefinitions(); };
	const rows = () => cached.flatMap((definition: Definition) => "type" in definition ? definition.items : [definition]);
	assert.deepEqual(rows().slice(0, 2).map(row => row.name), setupRows);

	// The host retains the definitions it last received. Opening the tab does not
	// call the legacy display override or regenerate them.
	hasRing = true;
	await plugin["saveConnection"]("https://worker.example", "vault-id");
	assert.equal(rows()[0]?.name, "Status");
	assert.ok(!rows().some(row => setupRows.includes(row.name)));
	assert.equal(rows().find(row => row.name === "Vault ID")?.desc, "vault-id");

	const me = new Uint8Array(16).fill(1), other = new Uint8Array(16).fill(2);
	const member = (id: Uint8Array) => ({ id, pairedAt: 0, pairedBy: me });
	const keys = Object.assign(new EventTarget(), {
		me: { id: me }, vaultId: me,
		state: { head: { members: [member(me)], recoveryPub: null } },
	});
	plugin["setSession"]({ keys } as unknown as NonNullable<Plugin["session"]>);
	assert.equal(rows().find(row => row.name === "Vault ID")?.desc, "vault-id\nOn the Worker and its dashboard: 01010101");
	assert.ok(rows().some(row => row.name === "01010101 (this device)"));
	assert.ok(rows().some(row => row.name === "Set up a recovery key"));
	keys.state.head.members.push(member(other));
	keys.dispatchEvent(new Event("membership"));
	const rendered: Row[] = [];
	const { Setting } = jiti(stub) as typeof import("obsidian");
	for (const row of rows()) row.render(new Setting({ rows: rendered } as never));
	assert.deepEqual(rendered.find(row => row.name === "02020202")?.buttons, ["Remove"]);
	assert.equal(rendered.find(row => row.name === "Vault ID")?.desc, "vault-id\nOn the Worker and its dashboard: 01010101");

	plugin["setSession"](null);
	assert.ok(!rows().some(row => row.name === "02020202" || row.name === "Delete this vault from the Worker"));
	const stopped = cached;
	keys.dispatchEvent(new Event("membership"));
	assert.equal(cached, stopped, "stopped sessions no longer refresh settings");
	hasRing = false;
	await plugin["saveConnection"]("https://worker.example", "");
	assert.deepEqual(rows().slice(0, 2).map(row => row.name), setupRows);
});

test("diagnostics keeps known device totals and redacted problems without scanning the vault", () => {
	const plugin = new Ownsync({} as never, {} as never);
	const scan = () => assert.fail("Diagnostics must not enumerate vault files");
	Object.assign(plugin, {
		app: { vault: { getFiles: scan, getMarkdownFiles: scan } },
		manifest: { version: "0.2.15" },
		recentProblems: ["disk Private/Note.md: ENOENT 'Private/Note.md'"],
	});
	assert.doesNotMatch(plugin.diagnostics(), /^Devices:/m);
	const here = new Uint8Array(16).fill(1), left = new Uint8Array(16).fill(2);
	Object.assign(plugin, {
		session: { keys: { state: { head: { members: [{ id: here }, { id: left }] } } } },
		leftDevices: new Set([shortId(left)]),
	});
	const report = plugin.diagnostics();
	assert.match(report, /^Devices: 1$/m);
	assert.match(report, /disk: \(details withheld\)/);
	assert.doesNotMatch(report, /Private|Note\.md|^Notes:|, attachments:|01010101|02020202/m);
});
