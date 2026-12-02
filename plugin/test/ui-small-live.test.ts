import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { EditorState, Text, Transaction, type TransactionSpec } from "@codemirror/state";
import { ViewUpdate, type EditorView, type PluginValue } from "@codemirror/view";
import {
	createLiveLetters, createLiveSession, remoteChangeAnnotation,
	type LiveClock, type LiveEditFrame, type LiveLettersConfig, type ParagraphFrame,
} from "../src/ui/live.ts";

class Clock implements LiveClock {
	time = 0;
	next = 0;
	timers = new Map<number, { at: number; fn: () => void }>();
	now = () => this.time;

	setTimeout(fn: () => void, delay: number) {
		const id = ++this.next;
		this.timers.set(id, { at: this.time + delay, fn });
		return id;
	}

	clearTimeout(id: unknown) { this.timers.delete(id as number); }

	advance(ms: number) {
		const end = this.time + ms;
		for (;;) {
			const next = [...this.timers].sort((a, b) => a[1].at - b[1].at)[0];
			if (!next || next[1].at > end) break;
			this.timers.delete(next[0]);
			this.time = next[1].at;
			next[1].fn();
		}
		this.time = end;
	}
}

class Element {
	className = "";
	textContent = "";
	hidden = false;
	writes = 0;
	children: Element[] = [];
	attrs = new Map<string, string>();
	colors = new Map<string, string>();
	style = { setProperty: (name: string, value: string) => this.colors.set(name, value) };
	ownerDocument = {
		createElement(tag: string) {
			assert.notEqual(tag, "style");
			return new Element();
		},
	};
	set innerHTML(_value: string) { assert.fail("Peer markup passed to innerHTML"); }
	setAttribute(name: string, value: string) { this.attrs.set(name, value); }
	append(element: Element) { this.children.push(element); }
	remove() { this.writes++; }
}

const peer = "phone";
const frame = (extra: Partial<LiveEditFrame> = {}): LiveEditFrame =>
	({ baseRev: 1, n: 1, session: peer, from: 0, to: 0, insert: "abc", ...extra });
const paragraph = (extra: Partial<ParagraphFrame> = {}): ParagraphFrame =>
	({ baseRev: 1, n: 1, session: peer, block: 2, ...extra });

// Real CM state, changes and ViewUpdate. Only the DOM and view shell are substituted.
function editor(doc = "a\nb\nc", config: Partial<LiveLettersConfig> = {}, enabled = true) {
	const clock = new Clock();
	const edits: (LiveEditFrame & { at: number })[] = [];
	const paragraphs: (ParagraphFrame & { at: number })[] = [];
	const api = createLiveLetters({
		baseRev: 1, clock, session: createLiveSession("self"),
		onSendEdit: value => edits.push({ ...value, at: clock.now() }),
		onSendParagraph: value => paragraphs.push({ ...value, at: clock.now() }),
		...config,
	});
	const dom = new Element();
	let tr: Transaction | undefined;
	let instance: PluginValue | undefined;
	const shell = {
		state: EditorState.create({ doc, extensions: enabled ? api.extension : [] }),
		dom, hasFocus: true, composing: false,
		plugin: () => instance,
		dispatch(spec: Transaction | TransactionSpec) {
			tr = spec instanceof Transaction ? spec : shell.state.update(spec);
			const update = createUpdate(view, tr.state, [tr]);
			shell.state = tr.state;
			instance?.update?.(update);
		},
	};
	const view = shell as unknown as EditorView;
	const createUpdate = (ViewUpdate as unknown as {
		create(view: EditorView, state: EditorState, transactions: Transaction[]): ViewUpdate;
	}).create;
	const plugin = api.extension[1] as unknown as {
		create(view: EditorView): PluginValue;
		domEventObservers?: { compositionstart(this: PluginValue): void; compositionend(this: PluginValue): void };
	};
	if (enabled) instance = plugin.create(view);
	return {
		api, view, shell, clock, edits, paragraphs, dom,
		get tr() { return tr!; },
		get indicator() { return dom.children[0]!; },
		dispatch: shell.dispatch,
		type(insert: string, from = 0, to = from, userEvent = "input.type") {
			shell.dispatch({ changes: { from, to, insert }, userEvent });
		},
		present(...sessions: string[]) { api.setPresent(view, sessions); },
		receive(extra: Partial<LiveEditFrame> = {}) { api.receiveEdit(view, frame(extra)); },
		marker(extra: Partial<ParagraphFrame> = {}) { api.receiveParagraph(view, paragraph(extra)); },
		composition(active: boolean, reportEvent = true) {
			shell.composing = active;
			if (reportEvent) plugin.domEventObservers?.[active ? "compositionstart" : "compositionend"]?.call(instance!);
		},
		ranges() {
			const ranges = [];
			const cursor = view.state.field(api.field).decorations.iter();
			while (cursor.value) {
				ranges.push({ from: cursor.from, to: cursor.to, ...cursor.value.spec });
				cursor.next();
			}
			return ranges;
		},
		ghost() {
			return this.ranges().find(range => range.widget)?.widget?.toDOM(view) as unknown as Element | undefined;
		},
		destroy() { instance?.destroy?.(); },
	};
}

test("1: trailing throttle per kind, coalesced cursor moves, no edit after save or destroy", () => {
	const e = editor("a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk");
	for (let i = 1; i <= 10; i++) {
		e.dispatch({ selection: { anchor: i * 2 } });
		e.clock.advance(5);
	}
	assert.equal(e.paragraphs.length, 0);
	e.clock.advance(10);
	assert.deepEqual(e.paragraphs.map(f => [f.at, f.block]), [[60, 20]]);
	e.dispatch({ selection: { anchor: 21 } });
	e.clock.advance(60);
	assert.equal(e.paragraphs.length, 1);
	for (let i = 0; i < 100; i++) {
		e.type("x");
		e.dispatch({ selection: { anchor: i % 2 ? 0 : i + 3 } });
		e.clock.advance(10);
	}
	e.clock.advance(60);
	assert.equal(e.edits.length, 17);
	for (const list of [e.edits, e.paragraphs]) {
		assert.ok(list.every((f, i) => !i || f.at - list[i - 1]!.at >= 60));
	}
	const count = e.edits.length;
	e.api.setBase(e.view, { baseRev: 2, baseText: "a" });
	e.clock.advance(60);
	assert.equal(e.edits.length, count);
	e.type("pending");
	e.destroy();
	e.clock.advance(60);
	assert.equal(e.edits.length, count);
	assert.equal(e.indicator.writes, 1);
});

test("2: exact five-second expiry and 500 code points on both sides", () => {
	const send = editor();
	send.type("😀".repeat(500));
	send.clock.advance(60);
	send.type("a");
	send.clock.advance(60);
	assert.equal(send.edits[0]?.insert, "😀".repeat(500));
	assert.equal(send.edits[1]?.insert, null);

	const e = editor();
	e.present(peer);
	e.receive({ insert: "😀".repeat(500) });
	assert.equal(e.ghost()?.textContent, "😀".repeat(500));
	e.clock.advance(4999);
	assert.ok(e.ghost());
	e.clock.advance(1);
	assert.equal(e.ghost(), undefined);
	assert.equal(e.indicator.hidden, true);
	e.receive({ n: 2, insert: "😀".repeat(501) });
	assert.equal(e.ghost(), undefined);
	assert.equal(e.indicator.hidden, false);
	e.receive({ n: 3, insert: null });
	assert.equal(e.ghost(), undefined);
	assert.equal(e.indicator.hidden, false);
});

test("3: revision, unsaved text, undo and save gate the ghost", () => {
	const e = editor();
	e.present(peer);
	e.receive({ n: 1, baseRev: 2 });
	assert.equal(e.ghost(), undefined);
	assert.equal(e.indicator.hidden, false);
	e.receive({ n: 2, to: 1 });
	assert.ok(e.ghost());
	assert.ok(e.ranges().some(range => range.class === "ownsync-live-deleted"));
	e.marker({ n: 3 });
	assert.ok(e.ranges().some(range => range.class === "ownsync-live-paragraph"));
	e.type("x");
	assert.equal(e.ghost(), undefined);
	assert.equal(e.indicator.hidden, false);
	e.dispatch({ changes: e.tr.changes.invert(e.tr.startState.doc), userEvent: "undo" });
	assert.ok(e.ghost());
	e.api.setBase(e.view, { baseRev: 1, baseText: "a\nb\nc" });
	assert.equal(e.ghost(), undefined);
	assert.equal(e.indicator.hidden, true);
});

test("save acknowledgement keeps later typing out of the revision base", () => {
	const e = editor("hello");
	e.present(peer);
	e.type("!", 5);
	e.type("xx");
	e.api.setBase(e.view, { baseRev: 2, baseText: "hello!" });
	e.receive({ baseRev: 2, from: 5, to: 5 });
	assert.equal(e.ghost(), undefined);
	assert.equal(e.indicator.hidden, false);
	e.type("y", 2);
	e.clock.advance(60);
	assert.deepEqual(e.edits.map(({ baseRev, from, to, insert }) => [baseRev, from, to, insert]),
		[[2, 0, 0, "xxy"]]);
});

test("4: shared receive order survives save and fade; switching presence clears both displays", () => {
	const e = editor();
	e.present(peer);
	e.receive({ n: 2 });
	e.receive({ n: 2, insert: "duplicate" });
	e.marker({ n: 1 });
	assert.equal(e.ghost()?.textContent, "abc");
	assert.equal(e.ranges().length, 1);
	e.marker({ n: 3 });
	e.marker({ n: 2, block: null });
	e.receive({ n: 3, insert: "duplicate" });
	assert.equal(e.ranges().length, 2);
	e.present("reopened");
	e.marker({ session: "reopened" });
	assert.deepEqual(e.ranges().map(r => r.from), [2]);
	e.receive({ n: 4 });
	assert.equal(e.ghost(), undefined);
	e.receive({ session: "reopened", n: 2 });
	e.api.setBase(e.view, { baseRev: 1, baseText: "a\nb\nc" });
	e.receive({ session: "reopened", n: 2 });
	assert.equal(e.ghost(), undefined);
	e.receive({ session: "reopened", n: 3 });
	e.clock.advance(5000);
	e.receive({ session: "reopened", n: 3 });
	assert.equal(e.ranges().length, 0);
	const session = createLiveSession("shared");
	const a = editor("", { session });
	const b = editor("", { session });
	a.type("a"); b.type("b");
	a.clock.advance(60); b.clock.advance(60);
	assert.deepEqual([a.edits[0]?.n, b.edits[0]?.n], [1, 2]);
});

test("paragraph frames missing either ordering field are refused", () => {
	const e = editor();
	e.present(peer);
	const { session, ...withoutSession } = paragraph({ n: 10 });
	const { n, ...withoutNumber } = paragraph();
	e.api.receiveParagraph(e.view, withoutSession as ParagraphFrame);
	e.api.receiveParagraph(e.view, withoutNumber as ParagraphFrame);
	assert.equal(e.view.state.field(e.api.field).peers.size, 0);
	assert.equal(e.ranges().length, 0);
	e.marker();
	assert.equal(e.ranges().length, 1);
});

test("5: present list filters both frames, handles repeated lists, and drops departed sessions", () => {
	const e = editor();
	for (let i = 0; i < 5000; i++) {
		const session = String(i);
		e.receive({ session });
		e.marker({ session });
	}
	assert.equal(e.view.state.field(e.api.field).peers.size, 0);
	e.present(peer);
	e.marker();
	e.receive({ n: 2 });
	e.present(peer);
	assert.equal(e.ranges().length, 2);
	e.present();
	assert.equal(e.ranges().length, 0);
	assert.equal(e.indicator.hidden, true);
	e.receive({ n: 2 });
	e.marker({ n: 3 });
	assert.equal(e.ranges().length, 0);
	e.present(peer);
	assert.equal(e.ranges().length, 0);
	e.marker();
	e.clock.advance(4999);
	assert.equal(e.ranges().length, 1);
	e.clock.advance(1);
	assert.equal(e.ranges().length, 0);
});

test("6: host transaction is remote and excluded from undo, and incoming text is never relayed", () => {
	const e = editor("a");
	e.type("local");
	e.api.setBase(e.view, { baseRev: 2, baseText: "locala REMOTE", docChanges: { from: 6, insert: " REMOTE" } });
	assert.equal(e.tr.annotation(remoteChangeAnnotation), true);
	assert.equal(e.tr.annotation(Transaction.remote), true);
	assert.equal(e.tr.annotation(Transaction.addToHistory), false);
	e.clock.advance(60);
	assert.equal(e.edits.length, 0);
	e.dispatch({ changes: { from: 0, to: 5 }, userEvent: "undo" });
	assert.equal(e.view.state.doc.toString(), "a REMOTE");
	e.clock.advance(60);
	e.dispatch({ changes: { from: 0, insert: "REMOTE " }, annotations: remoteChangeAnnotation.of(true) });
	e.type("k");
	e.clock.advance(60);
	assert.equal(e.edits.length, 1);
	e.api.setBase(e.view, { baseRev: 3, baseText: "kREMOTE a REMOTE" });
	e.type("k");
	e.clock.advance(60);
	assert.equal(e.edits[e.edits.length - 1]?.insert, "k");
});

test("7: composition suspends an existing send timer and sends once after end", () => {
	const e = editor();
	e.type("x");
	e.composition(true);
	e.type("漢", 0, 1, "input.type.compose");
	e.dispatch({ selection: { anchor: 3 } });
	e.clock.advance(600);
	assert.equal(e.edits.length + e.paragraphs.length, 0);
	e.api.setBase(e.view, { baseRev: 2, baseText: "a\nb\nc" });
	e.composition(false);
	e.clock.advance(59);
	assert.equal(e.edits.length, 0);
	e.clock.advance(1);
	assert.equal(e.edits.length, 1);
	assert.equal(e.edits[0]?.insert, "漢");
	assert.equal(e.edits[0]?.baseRev, 2);
});

test("queued edit resumes when the view stops composing without a plugin end event", () => {
	const e = editor();
	e.composition(true);
	e.type("漢", 0, 0, "input.type.compose");
	e.clock.advance(600);
	assert.equal(e.edits.length, 0);
	e.composition(false, false);
	e.clock.advance(60);
	assert.deepEqual(e.edits.map(f => f.insert), ["漢"]);
	e.type("字", 1);
	e.clock.advance(60);
	assert.deepEqual(e.edits.map(f => f.insert), ["漢", "漢字"]);
});

test("8: two sessions share one indicator, and claimed identity never affects the UI", () => {
	const e = editor();
	e.present(peer, "other", "self");
	e.receive({ session: "self", insert: "loopback" });
	e.marker({ session: "self", n: 2 });
	assert.equal(e.ranges().length, 0);
	assert.equal(e.indicator.hidden, true);

	const claimed = { device: { id: "other", name: "Impostor", color: "#aBc123" } };
	e.api.receiveEdit(e.view, { ...frame({ insert: "<script>\u202ex\u200cy\u200d" }), ...claimed });
	assert.equal(e.ghost()?.textContent, "<script>x\u200cy\u200d");
	assert.equal(e.ghost()?.colors.size, 0);
	assert.equal(e.ghost()?.attrs.get("aria-hidden"), "true");
	assert.equal(e.indicator.textContent, "Typing…");
	assert.equal(e.indicator.attrs.get("role"), "status");
	e.api.receiveParagraph(e.view, { ...paragraph({ n: 2 }), ...claimed });
	assert.equal(e.indicator.textContent, "Typing…");
	assert.equal(e.ranges().find(r => r.class === "ownsync-live-paragraph")?.attributes, undefined);
	e.api.receiveEdit(e.view, { ...frame({ session: "other", from: 4, to: 4 }), ...claimed });
	assert.equal(e.ranges().filter(r => r.widget).length, 2);
	assert.equal(e.indicator.textContent, "Typing…");
	assert.deepEqual([...e.clock.timers.values()].map(t => t.at), [5000]);

	e.present("other", "self");
	assert.equal(e.ranges().length, 1);
	assert.equal(e.indicator.textContent, "Typing…");
	e.present("self");
	assert.equal(e.ranges().length, 0);
	assert.equal(e.indicator.hidden, true);

	e.type("local");
	e.dispatch({ selection: { anchor: 1 } });
	e.clock.advance(60);
	assert.equal(e.edits[0]?.session, "self");
	assert.equal(e.paragraphs[0]?.session, "self");
	assert.equal("device" in e.edits[0]!, false);
	assert.equal("device" in e.paragraphs[0]!, false);

	const src = readFileSync(new URL("../src/ui/live.ts", import.meta.url), "utf8");
	assert.doesNotMatch(src, /innerHTML|from .*sync\/|fetch\(/);
});

test("9: typing and cursor movement on 1.9M characters never stringify or slice the untouched gap", () => {
	const doc = "a".repeat(94).concat("\n").repeat(20000);
	const stringify = Text.prototype.toString;
	const slice = Text.prototype.sliceString;
	const times: number[][] = [];
	Text.prototype.toString = function () { return assert.fail("Stringified editor document"); };
	Text.prototype.sliceString = function (this: Text, from, to = this.length, sep) {
		assert.ok(to - from < 2000, `Read ${to - from} chars from a note`);
		return slice.call(this, from, to, sep);
	};
	try {
		for (const enabled of [false, true]) {
			const e = editor(doc, {}, enabled);
			const samples: number[] = [];
			for (let repeat = 0; repeat < 7; repeat++) {
				let start = performance.now();
				for (let i = 0; i < 240; i++) {
					e.type("x", i % 2 ? 0 : e.view.state.doc.length);
					e.clock.advance(60);
				}
				samples.push((performance.now() - start) / 240);
				start = performance.now();
				for (let i = 1; i <= 240; i++) {
					e.dispatch({ selection: { anchor: i * 95 } });
					e.clock.advance(60);
				}
				samples.push((performance.now() - start) / 240);
			}
			if (enabled) assert.equal(e.edits[e.edits.length - 1]?.insert, null);
			times.push([0, 1].map(offset => samples.filter((_, i) => i % 2 === offset).sort((a, b) => a - b)[3]!));
		}
	} finally {
		Text.prototype.toString = stringify;
		Text.prototype.sliceString = slice;
	}
	console.log("1.9M chars, median ms/update [typing, cursor], without then with live:", times);
});

test("10: only the first line, blank first lines stay blank, UTF-16 pairs stay whole", () => {
	const e = editor("😀");
	e.present(peer);
	e.receive({ insert: "x" + "\n".repeat(499) });
	assert.equal(e.ghost()?.textContent, "x");
	e.receive({ n: 2, insert: "\n".repeat(499) + "x" });
	assert.equal(e.ghost(), undefined);
	assert.equal(e.indicator.hidden, false);
	e.receive({ n: 3, from: 1, to: 1 });
	assert.equal(e.ghost(), undefined);
	e.type("😁", 0, 2);
	e.clock.advance(60);
	assert.deepEqual([e.edits[0]?.from, e.edits[0]?.to, e.edits[0]?.insert], [0, 2, "😁"]);
});

test("11: receive, present and expire preserve the exact doc and selection", () => {
	const e = editor();
	e.dispatch({ selection: { anchor: 1, head: 4 } });
	const { doc, selection } = e.view.state;
	e.present(peer);
	e.receive();
	e.marker({ n: 2 });
	e.clock.advance(5000);
	assert.strictEqual(e.view.state.doc, doc);
	assert.strictEqual(e.view.state.selection, selection);
	assert.equal(e.edits.length, 0);
});

test("local paste, cut, drop, undo clearing and redo", () => {
	const e = editor("original");
	for (const event of ["input.paste", "delete.cut", "input.drop"]) {
		e.type(event, 0, e.view.state.doc.length, event);
		e.clock.advance(60);
		assert.equal(e.edits[e.edits.length - 1]?.insert, event);
	}
	e.dispatch({ changes: { from: 0, to: e.view.state.doc.length, insert: "original" }, userEvent: "undo" });
	e.clock.advance(60);
	assert.equal(e.edits[e.edits.length - 1]?.insert, "");
	e.type("redo", 0, 8, "redo");
	e.clock.advance(60);
	assert.equal(e.edits[e.edits.length - 1]?.insert, "redo");
});

test("paragraph maps through changes, hides on a different revision and clears on request", () => {
	const e = editor();
	e.present(peer);
	e.marker();
	e.type("x\n");
	assert.equal(e.ranges()[0]?.from, 4);
	e.marker({ n: 2, baseRev: 2 });
	assert.equal(e.ranges().length, 0);
	e.dispatch({ selection: { anchor: 4 } });
	e.clock.advance(60);
	assert.equal(e.paragraphs[0]?.block, 2);
	e.api.clearParagraph(e.view);
	e.clock.advance(60);
	assert.equal(e.paragraphs[1]?.block, null);
	e.shell.hasFocus = false;
	e.dispatch({ selection: { anchor: 6 } });
	e.clock.advance(60);
	assert.equal(e.paragraphs.length, 2);
});
