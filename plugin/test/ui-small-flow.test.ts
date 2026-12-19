import assert from "node:assert/strict";
import test from "node:test";
import { CHANGED, FAILED, Flow, LOAD_FAILED, NO_ROOM, OFFLINE, UNKNOWN, type Result } from "../src/ui/flow";
import { missingList, type Missing } from "../src/ui/missing";
import { unsavedList, type Unsaved } from "../src/ui/unsaved";

const note = (n: number, change = 1, extra: Partial<Unsaved> = {}): Unsaved => ({
	session: "s" + n, change, name: `Note ${n}`, path: `Note ${n}.md`, saved: "today", text: "typed " + n, ...extra,
});
function rig(offers: Unsaved[]) {
	const calls: string[] = [], told: string[] = [], answers: { resolve(r: Result): void; reject(e: unknown): void }[] = [];
	const act = (name: string) => (o: Unsaved) => { calls.push(name + " " + o.session + ":" + o.change); return new Promise<Result>((resolve, reject) => answers.push({ resolve, reject })); };
	const state = { offers };
	const flow = new Flow(unsavedList({ offers: () => state.offers, restore: act("restore"), discard: act("discard") }), m => told.push(m));
	let draws = 0;
	flow.redraw = () => { draws++; };
	const ready = flow.refresh();
	const press = (n: number, of: readonly Unsaved[]) => flow.press(flow.list.each[n]!, of);
	return { flow, state, calls, told, answers, press, ready, draws: () => draws };
}
const confirm = <T>(flow: Flow<T>) => { const asked = flow.asking; assert.ok(asked); void flow.press(asked.action, asked.items); return tick(); };
const tick = () => new Promise(r => setImmediate(r));

test("an action runs on exactly what was shown, once, and claims nothing before the answer", async () => {
	const r = rig([note(1), note(2)]);
	await r.ready;
	void r.press(1, [r.flow.items[0]!]);
	void r.press(1, [r.flow.items[1]!]);
	await tick();
	assert.deepEqual(r.calls, ["restore s1:1"]);
	assert.equal(r.flow.message, "");
	assert.equal(r.flow.busy, true);
	r.state.offers = [note(2)];
	r.answers[0]!.resolve("done");
	await tick();
	assert.equal(r.flow.busy, false);
	assert.deepEqual(r.flow.items.map(o => o.session), ["s2"]);
	assert.match(r.flow.message, /^Restore queued\./);
});

test("discarding asks first; cancel, a change in between, and another item run nothing", async () => {
	const r = rig([note(1), note(2)]);
	await r.ready;
	await r.press(0, [r.flow.items[0]!]);
	assert.ok(r.flow.asking);
	assert.deepEqual(r.calls, []);
	await r.press(0, [r.flow.items[1]!]);
	assert.equal(r.flow.asking?.items[0]?.session, "s2");
	assert.deepEqual(r.calls, []);
	r.flow.cancel();
	assert.equal(r.flow.asking, undefined);
	await r.press(0, [r.flow.items[0]!]);
	r.state.offers = [note(1, 2), note(2)];
	await r.flow.refresh();
	assert.equal(r.flow.asking, undefined);
	assert.equal(r.flow.message, CHANGED);
	assert.deepEqual(r.calls, []);
	await r.press(0, [r.flow.items[0]!]);
	await confirm(r.flow);
	await tick();
	assert.deepEqual(r.calls, ["discard s1:2"]);
});

test("every other answer is told truthfully from RESULTS and errors never leak", async () => {
	for (const [answer, message] of [
		["changed", CHANGED],
		["failed", FAILED],
		["no room", NO_ROOM],
		["offline", OFFLINE],
		[{ partly: ["\u202Ea.md", "b.md"] }, "Done, except: a.md, b.md."],
		[{ partly: [] }, UNKNOWN],
		["toString", UNKNOWN],
		["yes", UNKNOWN],
	] as const) {
		const r = rig([note(1)]);
		await r.ready;
		void r.press(1, r.flow.items);
		await tick();
		r.answers[0]!.resolve(answer as Result);
		await tick();
		assert.equal(r.flow.message, message);
		assert.equal(r.flow.items.length, 1);
	}
	const r = rig([note(1)]);
	await r.ready;
	void r.press(1, r.flow.items);
	await tick();
	r.answers[0]!.reject(new Error("secret path"));
	await tick();
	assert.equal(r.flow.message, UNKNOWN);
	r.flow.list.each[1]!.run = () => { throw new Error("at once"); };
	await r.press(1, r.flow.items);
	assert.equal(r.flow.message, UNKNOWN);
	assert.equal(r.flow.busy, false);
});

test("a window closed while an action runs: the result is told, a reopened window is still locked, and no-window press asks nothing", async () => {
	const r = rig([note(1)]);
	await r.ready;
	void r.press(1, r.flow.items);
	await tick();
	r.flow.close();
	await r.press(0, [note(1)]);
	assert.equal(r.flow.asking, undefined);
	const before = r.draws();
	let redraws = 0;
	r.flow.redraw = () => { redraws++; };
	await r.flow.refresh();
	await r.press(0, [note(1)]);
	assert.deepEqual(r.calls, ["restore s1:1"]);
	r.flow.close();
	await r.press(0, [note(1)]);
	assert.equal(r.flow.asking, undefined);
	r.answers[0]!.resolve("done");
	await tick();
	assert.equal(r.told.length, 1);
	assert.match(r.told[0]!, /^Restore queued\./);
	assert.equal(r.draws(), before);
	assert.equal(redraws, 0);
	await r.press(0, [note(1)]);
	assert.equal(r.flow.asking, undefined);
});

test("missing files: nothing is deleted without the number being confirmed, again on every retry", async () => {
	const items: Missing[] = [1, 2].map(n => ({ item: "i" + n, rev: 1, path: `Folder/Note ${n}.md`, changed: "yesterday" }));
	const calls: string[] = [];
	const flow = new Flow(missingList({ missing: () => items, bringBack: async m => { calls.push("back " + m.length); return { partly: ["\u202ENote 1.md"] }; },
		deleteEverywhere: async m => { calls.push("delete " + m.map(x => x.item)); return "failed"; } }), () => {});
	flow.redraw = () => {};
	await flow.refresh();
	const remove = flow.list.all![1]!;
	await flow.press(remove, flow.items);
	assert.match(remove.ask!(flow.asking!.items), /^Delete 2 notes on every device\?/);
	assert.deepEqual(calls, []);
	await flow.press(remove, flow.asking!.items);
	assert.deepEqual(calls, ["delete i1,i2"]);
	assert.equal(flow.message, FAILED);
	await flow.press(remove, flow.items);
	assert.deepEqual(calls, ["delete i1,i2"]);
	flow.cancel();
	await flow.press(flow.list.each[1]!, [flow.items[0]!]);
	assert.match(flow.asking!.action.ask!(flow.asking!.items), /^Delete Folder\/Note 1\.md on every device\?/);
	flow.cancel();
	await flow.press(flow.list.all![0]!, flow.items);
	assert.deepEqual(calls[calls.length - 1], "back 2");
	assert.equal(flow.message, "Done, except: Note 1.md.");
	assert.equal(flow.asking, undefined);
});

test("failed load uses LOAD_FAILED and never overwrites a restore result", async () => {
	let failLoad = true;
	const flow = new Flow<Unsaved>({
		...unsavedList({ offers: () => [note(1)], restore: async () => { failLoad = true; return "done"; }, discard: async () => "done" }),
		load: async () => { if (failLoad) throw new Error("boom"); return [note(1)]; },
	}, () => {});
	flow.redraw = () => {};
	await flow.refresh();
	assert.equal(flow.loadFailed, true);
	assert.equal(flow.message, LOAD_FAILED);
	failLoad = false;
	await flow.refresh();
	assert.equal(flow.loadFailed, false);
	await flow.press(flow.list.each[1]!, flow.items);
	assert.equal(flow.message, "Restore queued. Your text will appear after sync. The previous version stays in History.");
	assert.equal(flow.loadFailed, true);
});

test("unsaved: damaged offers hide Restore and all available typing is selectable", async () => {
	const offers: Unsaved[] = [
		note(1, 1, { text: "+ added line" }),
		note(2, 1, { damaged: true, text: "surviving fragment" }),
	];
	const list = unsavedList({ offers: () => offers, restore: async () => "done", discard: async () => "done" });
	assert.equal(await list.preview?.(offers[0]!), "+ added line");
	assert.equal(await list.preview?.(offers[1]!), "surviving fragment");
	assert.equal(list.selectablePreview, true);
	const restore = list.each[1]!;
	assert.equal(restore.when?.([offers[0]!]), true);
	assert.equal(restore.when?.([offers[1]!]), false);
	assert.match(list.detail(offers[1]!), /Damaged copy/);
});

test("successful retry clears load text while preserving an earlier action result", async () => {
	const r = rig([note(1)]);
	await r.ready;
	const load = r.flow.list.load;
	r.flow.list.load = async () => { throw Error("broken read"); };
	await r.flow.refresh();
	assert.equal(r.flow.message, LOAD_FAILED);
	r.flow.list.load = load;
	await r.flow.refresh();
	assert.equal(r.flow.message, "");

	const action = r.press(1, r.flow.items);
	await tick();
	r.answers[0]!.resolve("done");
	await action;
	const actionMessage = r.flow.message;
	assert.match(actionMessage, /^Restore queued\./);
	r.flow.list.load = async () => { throw Error("broken read"); };
	await r.flow.refresh();
	assert.equal(r.flow.message, LOAD_FAILED);
	r.flow.list.load = load;
	await r.flow.refresh();
	assert.equal(r.flow.message, actionMessage);
});
