import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import type { FakeEl as FakeElType } from "./ui-small-obsidian";
import type { Result } from "../src/ui/flow";
import type { ResolveChoice, ResolvePart } from "../src/ui/resolve";

const stub = fileURLToPath(new URL("./ui-small-obsidian.ts", import.meta.url));
const jiti = createJiti(import.meta.url, { alias: { obsidian: stub }, tryNative: false });
const { FakeEl, Notice } = jiti("./ui-small-obsidian.ts") as typeof import("./ui-small-obsidian");
const { CHANGED, FAILED, Flow, NO_ROOM, OFFLINE, UNKNOWN } = jiti("../src/ui/flow.ts") as typeof import("../src/ui/flow");
const { mountResolveBanner, partHeading, resolveList, summaryText } = jiti("../src/ui/resolve.ts") as typeof import("../src/ui/resolve");

const tick = () => new Promise(r => setImmediate(r));
const deferred = <T>() => {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
};

const sampleParts = (): ResolvePart[] => [
	{ id: "p1", mine: "My first paragraph", theirs: "Their first paragraph", mineDevice: "Laptop", theirsDevice: "Phone", line: 12 },
	{ id: "p2", mine: "Second local", theirs: "Second remote", mineDevice: "Desktop", theirsDevice: "iPad" },
];

const toggleBtnOf = (root: FakeElType) =>
	root.all().find(e => e.tag === "button" && "aria-expanded" in e.attrs);

const partElOf = (root: FakeElType, headingPrefix: string) =>
	root.children[2]!.children.find(p =>
		p.all().some(e => e.classes.includes("setting-item-heading") && e.all().some(c => c.text.startsWith(headingPrefix))));

const partButtons = (root: FakeElType, headingPrefix: string) =>
	partElOf(root, headingPrefix)?.all().filter(e => e.tag === "button") ?? [];

test("direct and wrapped resolve banners keep the editor spacing selector until the last banner is removed", () => {
	const container = new FakeEl("div");
	const editor = container.createDiv({ cls: "markdown-source-view" });
	const wrapper = container.createDiv();
	editor.before(wrapper);
	const mount = (parent: FakeElType, before?: FakeElType) => mountResolveBanner(
		parent as unknown as HTMLElement,
		new Flow(resolveList({ parts: async () => [], resolve: async () => "done" }), () => {}),
		before as unknown as Element | undefined,
	);
	const usesBannerSpacing = () => {
		const previous = container.children[container.children.indexOf(editor) - 1];
		return previous?.classes.some(cls => cls === "ownsync-resolve" || cls === "ownsync-resolve-wrapper") ?? false;
	};
	const firstWrapped = mount(wrapper);
	const secondWrapped = mount(wrapper);
	assert.equal(usesBannerSpacing(), true);
	firstWrapped.destroy();
	assert.equal(usesBannerSpacing(), true);
	secondWrapped.destroy();
	assert.equal(usesBannerSpacing(), false);

	const firstDirect = mount(container, editor);
	const secondDirect = mount(container, editor);
	assert.equal(usesBannerSpacing(), true);
	secondDirect.destroy();
	assert.equal(usesBannerSpacing(), true);
	firstDirect.destroy();
	assert.equal(usesBannerSpacing(), false);
	assert.deepEqual(container.children, [wrapper, editor]);
});

test("resolveList words, partHeading, and Keep Both visibility on empty sides", () => {
	assert.equal(summaryText(1), "1 part was changed on both devices");
	assert.equal(summaryText(2), "2 parts were changed on both devices");
	assert.equal(partHeading(0, 2, 12), "Part 1 of 2 · line 12");
	assert.equal(partHeading(1, 2), "Part 2 of 2");
	const list = resolveList({ parts: async () => [], resolve: async () => "done" });
	assert.deepEqual(list.each.map(a => a.label([])), ["Keep Mine", "Keep Theirs", "Keep Both"]);
	const bothWhen = list.each[2]!.when!;
	assert.equal(bothWhen([{ id: "1", mine: "a", theirs: "b", mineDevice: "A", theirsDevice: "B" }]), true);
	assert.equal(bothWhen([{ id: "1", mine: "", theirs: "b", mineDevice: "A", theirsDevice: "B" }]), false);
	assert.equal(bothWhen([{ id: "1", mine: "a", theirs: "", mineDevice: "A", theirsDevice: "B" }]), false);
	assert.equal(bothWhen([{ id: "1", mine: " ", theirs: "\n", mineDevice: "A", theirsDevice: "B" }]), true);
});

test("starts collapsed by default, touches nothing until clicked, uses Setting/setIcon, no style element", async () => {
	let currentParts = sampleParts();
	let resolveCalls = 0;
	const flow = new Flow(resolveList({
		parts: async () => currentParts,
		resolve: async () => { resolveCalls++; return "done"; },
	}), () => {});
	const banner = mountResolveBanner(new FakeEl("div") as unknown as HTMLElement, flow);
	await tick();
	const root = banner.element as unknown as FakeElType;

	assert.equal(resolveCalls, 0);
	assert.equal(banner.isExpanded(), false);
	assert.equal(root.all().some(e => e.tag === "style" || e.tag === "svg"), false);
	assert.equal(toggleBtnOf(root)!.attrs["aria-expanded"], "false");
	assert.equal(toggleBtnOf(root)!.all().some(e => e.attrs["data-icon"] === "chevron-right"), true);
	assert.equal(toggleBtnOf(root)!.all().some(e => e.text === "2 parts were changed on both devices"), true);
	assert.equal(root.all().some(e => e.classes.includes("setting-item")), false);

	const toggle = toggleBtnOf(root)!;
	toggle.focus();
	toggle.onclick?.();
	assert.equal(banner.isExpanded(), true);
	assert.strictEqual(FakeEl.active, toggle);
	assert.equal(toggle.attrs["aria-expanded"], "true");
	assert.equal(toggle.all().some(e => e.attrs["data-icon"] === "chevron-down"), true);
	assert.equal(root.all().filter(e => e.classes.includes("setting-item-heading")).length, 2);
	assert.equal(partElOf(root, "Part 1 of 2 · line 12")!.all().find(e => e.classes.includes("setting-item-heading"))!.all().some(e => e.tag === "button"), false);
	assert.deepEqual(partButtons(root, "Part 1 of 2 · line 12").map(b => b.text), ["Keep Mine", "Keep Theirs", "Keep Both"]);
	assert.equal(partElOf(root, "Part 1 of 2 · line 12")!.all().filter(e => e.classes.includes("ownsync-side")).length, 2);
	assert.equal(partElOf(root, "Part 1 of 2 · line 12")!.all().filter(e => e.classes.includes("ownsync-shown")).length, 2);
	assert.equal(resolveCalls, 0);

	currentParts = [];
	await flow.refresh();
	assert.equal(toggle.hidden, true);
	assert.equal(banner.isExpanded(), false);

	currentParts = [sampleParts()[1]!];
	await flow.refresh();
	assert.equal(toggle.hidden, false);
	assert.equal(toggle.all().some(e => e.text === "1 part was changed on both devices"), true);
	assert.equal(banner.isExpanded(), false);
});

test("empty side hides Keep Both and shows Deleted; untrusted text and BiDi overrides are safe", async () => {
	const flow = new Flow(resolveList({
		parts: async () => [
			{
				id: "both",
				mine: "Mine <script>alert(1)</script>",
				theirs: "مرحبا <img src=x>",
				mineDevice: "\u202EMac\u202C",
				theirsDevice: "هاتف <svg>",
			},
			{ id: "del-theirs", mine: "Kept", theirs: "", mineDevice: "Laptop", theirsDevice: "" },
		],
		resolve: async () => "done",
	}), () => {});
	const banner = mountResolveBanner(new FakeEl("div") as unknown as HTMLElement, flow);
	await tick();
	const root = banner.element as unknown as FakeElType;
	toggleBtnOf(root)!.onclick?.();

	assert.equal(root.all().some(e => e.tag === "script" || e.tag === "img" || e.tag === "svg"), false);
	const allText = root.all().map(e => e.text).join("\n");
	assert.equal(allText.includes("Mine <script>alert(1)</script>"), true);
	assert.equal(allText.includes("\u202E"), false);
	assert.equal(allText.includes("Deleted"), true);
	assert.equal(root.all().some(e => e.attrs.dir === "auto" && e.text === "Mine <script>alert(1)</script>"), true);
	assert.deepEqual(partButtons(root, "Part 1 of 2").map(b => b.text), ["Keep Mine", "Keep Theirs", "Keep Both"]);
	assert.deepEqual(partButtons(root, "Part 2 of 2").map(b => b.text), ["Keep Mine", "Keep Theirs"]);
});

test("double-click ignored, Enter works, one request at a time, refresh while busy neither sends nor loses", async () => {
	let hostParts = sampleParts();
	let loadCalls = 0;
	const sent: [string, ResolveChoice][] = [];
	const gates: ReturnType<typeof deferred<Result>>[] = [];
	const flow = new Flow(resolveList({
		parts: async () => { loadCalls++; return hostParts; },
		resolve: (p, choice) => {
			sent.push([p.id, choice]);
			const d = deferred<Result>();
			gates.push(d);
			return d.promise;
		},
	}), () => {});
	const banner = mountResolveBanner(new FakeEl("div") as unknown as HTMLElement, flow);
	await tick();
	const root = banner.element as unknown as FakeElType;
	toggleBtnOf(root)!.onclick?.();
	assert.equal(loadCalls, 1);

	// Double-click (detail 2) ignored; Enter (detail 0) starts request and keeps focus inside bodyEl.
	const btn0 = partButtons(root, "Part 1 of 2")[0]!;
	btn0.focus();
	btn0.onclick?.({ detail: 2 });
	await tick();
	assert.equal(sent.length, 0);
	btn0.onclick?.({ detail: 0 });
	await tick();
	assert.equal(sent.length, 1);
	assert.equal(root.children[0]!.text, "Applying…");
	assert.strictEqual(FakeEl.active, root.children[2]);
	assert.equal(root.children[2]!.attrs.tabindex, "-1");

	// All buttons disabled across the whole banner; clicking another part does nothing.
	for (const b of [...partButtons(root, "Part 1 of 2"), ...partButtons(root, "Part 2 of 2")]) {
		assert.equal(b.disabled, true);
		b.onclick?.({ detail: 1 });
	}
	await tick();
	assert.equal(sent.length, 1);

	// refresh() during running action neither calls parts() nor loses host updates made meanwhile.
	hostParts = [sampleParts()[1]!, { id: "p3", mine: "Third A", theirs: "Third B", mineDevice: "A", theirsDevice: "B" }];
	assert.equal(flow.refresh(), undefined);
	assert.equal(loadCalls, 1);

	gates[0]!.resolve("done");
	await tick();
	await tick();
	assert.equal(loadCalls, 2);
	assert.deepEqual(flow.items.map(p => p.id), ["p2", "p3"]);
	assert.equal(root.children[0]!.text, "Part resolved. 2 parts were changed on both devices.");

	// Resolve remaining two parts -> All conflicted parts resolved.
	hostParts = [flow.items[1]!];
	partButtons(root, "Part 1 of 2")[1]!.onclick?.({ detail: 1 });
	await tick();
	gates[1]!.resolve("done");
	await tick();
	await tick();
	assert.equal(root.children[0]!.text, "Part resolved. 1 part was changed on both devices.");

	hostParts = [];
	partButtons(root, "Part 1 of 1")[0]!.onclick?.({ detail: 1 });
	await tick();
	gates[2]!.resolve("done");
	await tick();
	await tick();
	assert.equal(root.children[0]!.text, "All conflicted parts resolved.");
	assert.equal(toggleBtnOf(root)!.hidden, true);
});

test("changed answer reloads new text with working buttons; errors use formatResult; destroy tells without redraw", async () => {
	let currentParts = [sampleParts()[0]!];
	let mode: "res" | "throw-offline" | "throw-err" = "res";
	let nextRes: unknown = "changed";
	const seenMines: string[] = [];
	const told: string[] = [];
	const gate = deferred<Result>();
	let holdGate = false;

	const flow = new Flow(resolveList({
		parts: async () => currentParts,
		resolve: async (p) => {
			seenMines.push(p.mine);
			if (holdGate) return gate.promise;
			if (mode === "throw-offline") throw Object.assign(new Error("net"), { offline: true });
			if (mode === "throw-err") throw new Error("secret stack");
			return nextRes as Result;
		},
	}), m => told.push(m));
	const banner = mountResolveBanner(new FakeEl("div") as unknown as HTMLElement, flow);
	await tick();
	const root = banner.element as unknown as FakeElType;
	toggleBtnOf(root)!.onclick?.();

	// "changed" reloads new text and leaves buttons enabled and working.
	currentParts = [{ ...sampleParts()[0]!, mine: "Updated paragraph" }];
	partButtons(root, "Part 1 of 1")[0]!.onclick?.({ detail: 1 });
	await tick();
	await tick();
	assert.equal(root.children[0]!.text, CHANGED);
	assert.equal(root.all().some(e => e.text === "Updated paragraph"), true);
	assert.equal(partButtons(root, "Part 1 of 1").every(b => !b.disabled), true);

	for (const [val, expected] of [
		["failed", FAILED],
		["no room", NO_ROOM],
		["offline", OFFLINE],
		["weird", UNKNOWN],
	] as const) {
		nextRes = val;
		partButtons(root, "Part 1 of 1")[0]!.onclick?.({ detail: 1 });
		await tick();
		await tick();
		assert.equal(root.children[0]!.text, expected);
	}
	assert.equal(seenMines[1], "Updated paragraph");

	mode = "throw-offline";
	partButtons(root, "Part 1 of 1")[0]!.onclick?.({ detail: 1 });
	await tick();
	await tick();
	assert.equal(root.children[0]!.text, OFFLINE);

	mode = "throw-err";
	partButtons(root, "Part 1 of 1")[0]!.onclick?.({ detail: 1 });
	await tick();
	await tick();
	assert.equal(root.children[0]!.text, UNKNOWN);
	assert.equal(root.all().some(e => e.text.includes("secret stack")), false);

	// destroy() during a running action tells result via tell() and never redraws.
	holdGate = true;
	partButtons(root, "Part 1 of 1")[0]!.onclick?.({ detail: 1 });
	banner.destroy();
	assert.equal(root.children.length, 0);
	assert.equal(flow.redraw, undefined);

	gate.resolve("done");
	await tick();
	assert.deepEqual(told, ["Part resolved."]);
	assert.equal(root.children.length, 0);
});

test("successive remote saves share one answer and a second region keeps its protected copies", async () => {
	const { ClashBanners } = jiti("../src/ui/clashBanners.ts") as typeof import("../src/ui/clashBanners");
	const mine = "local\nunchanged\nsecond\n";
	const screen = { value: mine, generation: 0, diskGeneration: 0 };
	const rows = [
		{ rev: 8, n: 1, text: "new\nunchanged\nsecond\n", revision: 5 },
		{ rev: 8, n: 2, text: mine, revision: 5 },
		{ rev: 7, n: 1, text: "new and longer\nunchanged\nother\n", revision: 4 },
		{ rev: 7, n: 2, text: mine, revision: 4 },
	];
	let listed = rows.slice(2);
	const releases: string[][] = [];
	const host = new ClashBanners({} as never, {
		review: async () => ({ screen, state: { base: { op: "base", content: mine } } }),
		client: {
			versions: async () => listed.map(r => ({ ...r, reason: "clash" })),
			version: async (_: string, k: {rev:number;n:number}) => {
				const r = rows.find(r => r.rev === k.rev && r.n === k.n)!;
				return { rev: r.revision, op: "save", last: { remote: "save" }, content: r.text };
			},
			resolve: async (_: string, _screen: unknown, _op: string, _range: unknown, _seen: string, _choice: string, slots: {rev:number;n:number}[]) => {
				releases.push(slots.map(s => s.rev + "/" + s.n));
				return true;
			},
		},
	} as never, () => true, () => true);
	const stale = (await host.parts("note"))[0]!;
	listed = rows;
	assert.equal(await host["answer"]("note", stale, "theirs"), "changed");
	assert.equal(releases.length, 0);
	const parts = await host.parts("note");
	assert.equal(parts.length, 2);
	assert.equal(parts[0]!.theirs, "new\n");
	assert.equal(await host["answer"]("note", parts[0]!, "theirs"), "done");
	assert.deepEqual(releases, [["8/1", "8/2"]]);
	listed = rows.slice(2);
	const remaining = await host.parts("note");
	assert.equal(remaining.length, 1);
	assert.equal(remaining[0]!.mine, "second\n");
	assert.equal(await host["answer"]("note", remaining[0]!, "mine"), "done");
	assert.deepEqual(releases[1], ["7/1", "7/2"]);
});

test("an unreadable saved copy leaves its pair protected and another pair available to resolve", async () => {
	const { ClashBanners } = jiti("../src/ui/clashBanners.ts") as typeof import("../src/ui/clashBanners");
	const mine = "local\n", theirs = "remote\n";
	const screen = { value: mine, generation: 0, diskGeneration: 0 };
	const slots = [1, 2, 3, 4].map(n => ({ rev: 4, n, reason: "clash" }));
	const releases: unknown[] = [];
	let readError = "Version unavailable";
	const host = new ClashBanners({} as never, {
		review: async () => ({ screen, state: { base: { op: "head", content: mine } } }),
		client: {
			versions: async () => slots,
			version: async (_: string, k: { n: number }) => {
				if (k.n === 2) throw Error(readError);
				return { content: k.n % 2 === 0 ? mine : theirs, last: {} };
			},
			replace: async (_: string, _text: string, _screen: unknown, _op: string, release: unknown) => {
				releases.push(release);
				return true;
			},
		},
	} as never, () => true, () => true);
	const parts = await host.parts("note");
	assert.equal(parts.length, 1);
	assert.equal(parts[0]!.theirs, theirs);
	assert.deepEqual(releases, []);
	readError = "Connection changed";
	await assert.rejects(host.parts("note", () => true, () => {}), /Connection changed/);
	assert.equal(await host["done"]("note", parts), "done");
	assert.deepEqual(releases, [slots.slice(2)]);
});

test("zero-row cleanup needs accounted-for text and an accepted guarded replacement", async () => {
	const { ClashBanners } = jiti("../src/ui/clashBanners.ts") as typeof import("../src/ui/clashBanners");
	const mine = "local\n";
	const screen = { value: mine, generation: 2, diskGeneration: 1 };
	let theirs = "remote\n", accepted = false;
	const slots = [1, 2].map(n => ({ rev: 4, n, reason: "clash" }));
	const calls: unknown[][] = [];
	const host = new ClashBanners({} as never, {
		review: async () => ({ screen, state: { base: { op: "head", content: mine } } }),
		client: {
			versions: async () => slots,
			version: async (_: string, k: { n: number }) => ({ content: k.n === 1 ? theirs : mine, last: {} }),
			replace: async (...args: unknown[]) => { calls.push(args); return accepted; },
		},
	} as never, () => true, () => true);
	assert.equal((await host.parts("note")).length, 1); // Only Mine matches.
	screen.value = "manual edit\n";
	assert.deepEqual(await host.parts("note"), []); // Neither side matches.
	assert.deepEqual(calls, []);
	const group = "note/4/1";
	host["answered"].set(group, new Set(["0"]));
	await host.parts("note");
	assert.deepEqual(calls.pop(), ["note", screen.value, screen, "head", slots]);
	assert.ok(host["answered"].has(group)); // A stale sample can retry.
	accepted = true;
	await host.parts("note");
	assert.equal(host["answered"].has(group), false);
	calls.length = 0;
	theirs = mine;
	await host.parts("note");
	assert.deepEqual(calls, []); // Identical old copies absent from the note remain protected.
	screen.value = mine;
	assert.deepEqual(await host.parts("note"), []);
	assert.deepEqual(calls.pop(), ["note", mine, screen, "head", slots]);
});

function resumeRig(count = 1) {
	const { ClashBanners } = jiti("../src/ui/clashBanners.ts") as typeof import("../src/ui/clashBanners");
	const win = Object.assign(new EventTarget(), {
		navigator: { onLine: true },
		setTimeout: (fn: () => void, delay: number) => Number(setTimeout(fn, delay)),
		clearTimeout: (id?: number) => clearTimeout(id),
	});
	const doc = Object.assign(new EventTarget(), { hidden: false, defaultView: win, activeElement: null });
	const views = Array.from({length: count}, () => {
		const contentEl = new FakeEl("div");
		contentEl.ownerDocument = doc;
		contentEl.createDiv({cls: "markdown-source-view"});
		return {contentEl, file: {path: "Note.md"}, getMode: () => "source"};
	});
	const slots = [1, 2].map(n => ({rev: 4, n, reason: "clash"}));
	const pending: ReturnType<typeof deferred<typeof slots>>[] = [];
	const state = {ready: false};
	const applied = deferred<boolean>();
	const host = new ClashBanners({
		workspace: {getLeavesOfType: () => views.map(view => ({view}))},
	} as never, {
		itemAt: (path: string) => path,
		review: async () => ({screen: {value: "mine\n"}, state: {base: {op: "head", content: "mine\n"}}}),
		client: {
			versions: () => {
				const request = deferred<typeof slots>();
				pending.push(request);
				return request.promise;
			},
			version: async (_: string, k: {n: number}) => ({content: k.n === 1 ? "theirs\n" : "mine\n", last: {}}),
			resolve: () => applied.promise,
		},
	} as never, () => true, () => state.ready);
	const setReady = (ready: boolean) => { state.ready = ready; host.refresh(); };
	const hide = (hidden: boolean) => { doc.hidden = hidden; doc.dispatchEvent(new Event("visibilitychange")); };
	const root = (i = 0) => views[i]!.contentEl.children[0]!;
	return {host, setReady, hide, root, pending, slots, views, applied};
}

test("clash banner waits for readiness and reloads the same note through hidden and reconnect races", async () => {
	const r = resumeRig();
	const notices = Notice.shown.length;
	r.host.layout();
	await tick();
	assert.equal(r.pending.length, 0);

	r.setReady(true);
	await tick();
	assert.equal(r.pending.length, 1);
	r.hide(true);
	r.setReady(false);
	r.hide(false);
	await tick();
	assert.equal(r.pending.length, 1);

	r.setReady(true);
	await tick();
	r.pending[1]!.resolve(r.slots);
	await tick();
	assert.equal(toggleBtnOf(r.root())!.hidden, false);
	toggleBtnOf(r.root())!.onclick?.();
	r.pending[0]!.reject(Error("Connection changed"));
	await tick();
	assert.equal(toggleBtnOf(r.root())!.attrs["aria-expanded"], "true");

	r.host.refresh();
	await tick();
	r.hide(true);
	r.hide(false); // The owner document woke while the connection remained available.
	await tick();
	r.pending[3]!.resolve(r.slots);
	r.pending[2]!.resolve([]); // Late success must not clear the current conflict.
	await tick();
	assert.equal(toggleBtnOf(r.root())!.hidden, false);
	assert.equal(r.root().children[0]!.text, "");
	assert.equal(Notice.shown.length, notices);
	r.host.close();
});

test("real clash read failures show one short Notice across leaves and resume; success restores the conflict", async () => {
	const r = resumeRig(2);
	const notices = Notice.shown.length;
	r.host.layout();
	r.setReady(true);
	await tick();
	for (const load of r.pending) load.reject(Error("Invalid Worker response"));
	await tick();
	assert.deepEqual(Notice.shown.slice(notices), ["Ownsync couldn't load conflicted parts."]);
	assert.equal(r.root().children[0]!.text, "");
	assert.equal(r.root(1).children[0]!.text, "");

	r.hide(true);
	r.setReady(false);
	r.hide(false);
	r.setReady(true);
	await tick();
	r.pending[2]!.reject(Error("Invalid Worker response"));
	r.pending[3]!.reject(Error("Invalid Worker response"));
	await tick();
	assert.equal(Notice.shown.length, notices + 1);

	r.host.refresh();
	await tick();
	r.pending[4]!.resolve(r.slots);
	r.pending[5]!.resolve(r.slots);
	await tick();
	assert.equal(toggleBtnOf(r.root())!.hidden, false);
	assert.equal(toggleBtnOf(r.root(1))!.hidden, false);
	r.host.close();
});

test("connection race gets one bounded retry and pending work is discarded when the pane switches or closes", async t => {
	t.mock.timers.enable({apis: ["setTimeout"]});
	const r = resumeRig();
	const notices = Notice.shown.length;
	r.host.layout();
	r.setReady(true);
	await tick();
	r.pending[0]!.reject(Error("Connection unavailable"));
	await tick();
	t.mock.timers.tick(250);
	await tick();
	r.pending[1]!.reject(Error("Connection changed"));
	await tick();
	t.mock.timers.tick(1000);
	await tick();
	assert.equal(r.pending.length, 2);

	r.hide(true);
	r.hide(false);
	await tick();
	r.pending[2]!.reject(Error("Connection unavailable"));
	await tick();
	r.views[0]!.file.path = "Other.md";
	r.host.layout();
	await tick();
	t.mock.timers.tick(250);
	await tick();
	assert.equal(r.pending.length, 4);
	r.host.close();
	r.pending[3]!.reject(Error("Invalid Worker response"));
	r.hide(true);
	r.hide(false);
	await tick();
	assert.equal(r.pending.length, 4);
	assert.equal(Notice.shown.length, notices);
});

test("a running conflict action retains its result through readiness loss and a failed follow-up read", async () => {
	const r = resumeRig();
	r.host.layout();
	r.setReady(true);
	await tick();
	r.pending[0]!.resolve(r.slots);
	await tick();
	toggleBtnOf(r.root())!.onclick?.();
	partButtons(r.root(), "Part 1 of 1")[0]!.onclick?.();
	await tick();
	r.pending[1]!.resolve(r.slots); // Revalidate the explicit action.
	await tick();

	r.setReady(false);
	r.setReady(true);
	assert.equal(r.root().children[0]!.text, "Applying…");
	r.applied.resolve(true);
	await tick();
	assert.equal(r.pending.length, 3);
	r.pending[2]!.reject(Error("Connection changed"));
	await tick();
	assert.equal(r.root().children[0]!.text, "Part resolved.");
	r.host.close();
});
