import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { EditorState, Text, Transaction, type TransactionSpec } from "@codemirror/state";
import { ViewUpdate, type EditorView, type PluginValue } from "@codemirror/view";
import { person } from "../src/ui/avatars.ts";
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
	parentElement?: Element;
	events = new Map<string, () => void>();
	classList = { add: (name: string) => { this.className += " " + name; } };
	constructor(readonly tag = "div") {}
	className = "";
	textContent = "";
	hidden = false;
	writes = 0;
	children: Element[] = [];
	attrs = new Map<string, string>();
	colors = new Map<string, string>();
	style = { backgroundColor: "", color: "", setProperty: (name: string, value: string) => this.colors.set(name, value) };
	ownerDocument = {
		defaultView: { createSpan: (options: ElementOptions) => this.createInOwnerDocument("span", options) },
	};
	get doc() { return this.ownerDocument; }
	private createInOwnerDocument(tag: string, options?: ElementOptions) {
		assert.notEqual(tag, "style");
		const element = new Element(tag);
		element.ownerDocument = this.ownerDocument;
		element.className = options?.cls ?? "";
		element.textContent = options?.text ?? "";
		for (const [name, value] of Object.entries(options?.attr ?? {})) element.setAttribute(name, value);
		element.hidden = !!options?.attr && "hidden" in options.attr;
		return element;
	}
	createEl(tag: string, options?: ElementOptions) {
		const element = this.createInOwnerDocument(tag, options);
		if (options?.prepend) this.prepend(element);
		else this.append(element);
		return element;
	}
	createDiv(options?: ElementOptions) { return this.createEl("div", options); }
	createSpan(options?: ElementOptions) { return this.createEl("span", options); }
	set innerHTML(_value: string) { assert.fail("Peer markup passed to innerHTML"); }
	setAttribute(name: string, value: string) { this.attrs.set(name, value); }
	append(element: Element) { element.parentElement = this; this.children.push(element); }
	prepend(element: Element) { element.parentElement = this; this.children.unshift(element); }
	addEventListener(type: string, callback: () => void) { this.events.set(type, callback); }
	querySelector(selector: string): Element | undefined {
		return this.children.find(el => el.className === selector.slice(selector.lastIndexOf(".") + 1)) ??
			this.children.map(el => el.querySelector(selector)).find(Boolean);
	}
	remove() {
		this.writes++;
		if (this.parentElement) this.parentElement.children = this.parentElement.children.filter(child => child !== this);
		this.parentElement = undefined;
	}
}

type ElementOptions = { cls?: string; text?: string; prepend?: boolean; attr?: Record<string, string> };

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
	const dom = new Element(), container = new Element(), actions = new Element();
	actions.ownerDocument = container.ownerDocument;
	actions.className = "view-actions";
	container.append(actions);
	Object.assign(dom, { closest: () => container });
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
	const indicator = dom.children[0]!;
	return {
		api, view, shell, clock, edits, paragraphs, dom, container, actions,
		get tr() { return tr!; },
		indicator,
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
	const e = editor(undefined, { deviceName: () => "Me" });
	for (let i = 0; i < 5000; i++) {
		const session = String(i);
		e.receive({ session, name: "Impostor", cursor: { anchor: 1, head: 1 } });
		e.marker({ session, name: "Impostor" });
		e.api.receivePresence(e.view, { session, open: true, name: "Impostor" }, 30000);
	}
	assert.equal(e.view.state.field(e.api.field).peers.size, 0);
	assert.equal(e.actions.children.length, 0);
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

test("presence uses clean text and derives colour only from the relay session", () => {
	const e = editor("abcd", { deviceName: () => "Me" });
	e.present(peer);
	const name = " <b>Alice</b>\u0000\u200D\uD800\u2028\u2029\u202E\u2066 Mobile ";
	const malicious = { session: peer, open: true, name, colour: "red", position: { baseRev: 1, cursor: { anchor: 1, head: 2 } } };
	e.api.receivePresence(e.view, malicious, 5000);
	const button = e.actions.children[0]!.children[0]!;
	assert.equal(button.attrs.get("aria-label"), "<b>Alice</b> Mobile");
	assert.equal(button.children[0]!.attrs.size, 0);
	assert.equal(button.children[0]!.style.backgroundColor, person(peer, "").colour);
	assert.notEqual(person("peer1", name).colour, person("peer2", name).colour);
	assert.equal(person(peer, "😀".repeat(41)).name, "😀".repeat(40));
	assert.equal(person(peer, "\u0000").name, "Another device");
	assert.equal(person(peer, {}).name, "Another device");
	const caret = e.ranges().find(range => range.widget)?.widget.toDOM(e.view) as unknown as Element;
	assert.equal(caret.children[0]?.textContent, "<b>Alice</b> Mobile");
	assert.equal(caret.ownerDocument, e.dom.ownerDocument);
	assert.equal(caret.children[0]?.ownerDocument, e.dom.ownerDocument);
	assert.equal(caret.parentElement, undefined);
});

test("cursor bounds, selection mapping, and removal on explicit leave and expiry", () => {
	const e = editor("abcd", { deviceName: () => "Me" });
	const opening = { session: peer, open: true, name: "Phone" };
	e.present(peer);
	for (const cursor of [{ anchor: -1, head: 4 }, { anchor: 0, head: 5 }, { anchor: 0, head: "2" }, { anchor: 0.5, head: 2 }, null]) {
		e.api.receivePresence(e.view, { ...opening, position: { baseRev: 1, cursor } }, 5000);
		assert.equal(e.ranges().length, 0);
	}
	e.api.receivePresence(e.view, { ...opening, position: { baseRev: 1, cursor: { anchor: 1, head: 3 } } }, 5000);
	e.dispatch({ changes: { from: 0, insert: "x" }, annotations: Transaction.remote.of(true) });
	assert.deepEqual(e.ranges().map(({from, to}) => [from, to]), [[2, 4], [4, 4]]);
	e.api.receivePresence(e.view, { ...opening, open: false }, 5000);
	assert.equal(e.ranges().length, 0);
	assert.equal(e.actions.children.length, 0);
	e.present(peer);
	e.api.receivePresence(e.view, { ...opening, position: { baseRev: 1, cursor: { anchor: 2, head: 2 } } }, 30000);
	e.clock.advance(29999);
	assert.equal(e.ranges().length, 1);
	e.clock.advance(1);
	assert.equal(e.ranges().length, 0);
	assert.equal(e.actions.children.length, 0);
	assert.equal(e.view.state.field(e.api.field).peers.size, 0);
});

test("header and floating avatars are omitted at zero, capped at three, and jump on click", () => {
	const e = editor("abcd", { deviceName: () => "Me" });
	assert.equal(e.actions.children.length, 0);
	e.present("one", "two", "three", "four", "five");
	const position = { baseRev: 1, cursor: { anchor: 2, head: 2 } };
	e.api.receivePresence(e.view, { session: "one", name: "Anna iPhone", open: true, position }, 5000);
	const first = e.actions.children[0]!.children[0]!;
	assert.equal(first.children[0]!.textContent, "AI");
	first.events.get("click")!();
	assert.equal(e.tr.effects.length, 1);
	assert.equal((e.tr.effects[0]!.value as { range: { head: number } }).range.head, 2);
	assert.equal(e.tr.scrollIntoView, false);
	for (const session of ["two", "three", "four", "five"])
		e.api.receivePresence(e.view, { session, name: session, open: true }, 5000);
	for (const group of [e.actions.children[0]!, e.container.children[1]!]) {
		assert.equal(group.ownerDocument, e.container.ownerDocument);
		assert.ok(group.children.every(el => el.ownerDocument === group.ownerDocument && el.children[0]?.ownerDocument === group.ownerDocument));
		assert.equal(group.children.filter(el => el.tag === "button").length, 3);
		assert.equal(group.children[3]?.children[0]?.textContent, "+2");
		assert.equal(group.children[3]?.attrs.get("aria-label"), "+2 more devices");
	}
	e.destroy();
	assert.equal(e.actions.children.length, 0);
	assert.equal(e.container.children.length, 1);
});

test("edit frames carry the cursor and same-line moves coalesce without sending during composition", () => {
	const e = editor("abcd", { deviceName: () => "Me" });
	e.dispatch({ changes: { from: 2, insert: "xy" }, selection: { anchor: 4 }, userEvent: "input.type" });
	e.clock.advance(60);
	assert.equal(e.edits.length, 1);
	assert.equal(e.edits[0]?.block, 0);
	assert.deepEqual(e.edits[0]?.cursor, { anchor: 4, head: 4, edit: e.edits[0]?.n });
	assert.equal(e.paragraphs.length, 0);
	const receiver = editor("abcd", { deviceName: () => "Other editor" });
	receiver.present(peer);
	receiver.api.receiveEdit(receiver.view, { ...e.edits[0]!, session: peer });
	assert.equal(receiver.ranges().filter(range => range.class === "ownsync-live-paragraph").length, 1);
	assert.ok(receiver.ghost()?.children.some(child => child.className.includes("ownsync-remote-caret")));
	e.composition(true);
	e.dispatch({ selection: { anchor: 1 }, userEvent: "select" });
	e.dispatch({ selection: { anchor: 3 }, userEvent: "select" });
	e.clock.advance(120);
	assert.equal(e.paragraphs.length, 0);
	e.composition(false);
	e.clock.advance(60);
	assert.equal(e.paragraphs.length, 1);
	assert.deepEqual(e.paragraphs[0]?.cursor, { anchor: 3, head: 3, edit: e.edits[0]?.n });
});

test("a cursor in live letters survives the installed edit and rejects a split surrogate", () => {
	const e = editor("abcd", { deviceName: () => "Me" });
	e.present(peer);
	e.receive({ from: 2, to: 2, insert: "😀x", name: "Phone", cursor: { anchor: 3, head: 3, edit: 1 } });
	assert.equal(e.view.state.field(e.api.field).peers.get(peer)?.cursor, undefined);
	e.receive({ n: 2, from: 2, to: 2, insert: "😀x", name: "Phone", cursor: { anchor: 4, head: 4, edit: 2 } });
	const ghost = e.ghost()!;
	assert.equal(ghost.children[0]?.textContent, "😀");
	assert.equal(ghost.ownerDocument, e.dom.ownerDocument);
	assert.equal(ghost.parentElement, undefined);
	assert.ok(ghost.children.every(child => child.ownerDocument === e.dom.ownerDocument));
	e.api.setBase(e.view, { baseRev: 2, baseText: "ab😀xcd", docChanges: { from: 2, insert: "😀x" } });
	assert.deepEqual(e.ranges().map(range => [range.from, range.to]), [[4, 4]]);
});

test("a stationary renewal keeps the caret, with the name only active for five seconds or on hover", () => {
	const e = editor("abcd", { deviceName: () => "Me" });
	e.present(peer);
	const opening = { session: peer, open: true, name: "Phone", position: { baseRev: 1, cursor: { anchor: 2, head: 2 } } };
	const caret = () => e.ranges().find(range => range.widget)?.widget?.toDOM(e.view) as unknown as Element;
	e.api.receivePresence(e.view, opening, 30000);
	assert.match(caret().className, /is-active/);
	e.clock.advance(5000);
	assert.equal(caret().className, "ownsync-remote-caret");
	e.clock.advance(10000);
	e.api.receivePresence(e.view, opening, 45000);
	assert.equal(caret().className, "ownsync-remote-caret");
	e.receive({ from: 2, to: 2, insert: "x", name: "Phone", cursor: { anchor: 3, head: 3, edit: 1 } });
	assert.match(e.ghost()?.children[1]?.className ?? "", /is-active/);
	e.clock.advance(5000);
	assert.equal(caret().className, "ownsync-remote-caret");
	assert.equal(caret().children[0]?.textContent, "Phone");
	assert.match(readFileSync(new URL("../styles.css", import.meta.url), "utf8"), /\.ownsync-remote-caret:hover > span/);
});

test("unusable renewals preserve the caret, and an explicit null clears it", () => {
	const e = editor("ab😀cd", { deviceName: () => "Me" });
	const remote = editor("ab😀cd");
	e.present(peer);
	const opening = { session: peer, open: true, name: { text: "spoof" } };
	e.api.receivePresence(e.view, { ...opening, position: { baseRev: 1, cursor: { anchor: 2, head: 2 } } }, 30000);
	assert.deepEqual(e.ranges().map(range => range.from), [2]);
	remote.composition(true);
	const composing = remote.api.presenceCursor(remote.view);
	assert.equal(composing, undefined);
	for (const position of [composing, 42, "text", [], {}, { baseRev: 1, cursor: "2" },
		{ baseRev: 1, cursor: { anchor: {}, head: 2 } }, { baseRev: 1, cursor: { anchor: 3, head: 3 } },
		{ baseRev: 2, cursor: { anchor: 1, head: 1 } }]) {
		e.api.receivePresence(e.view, { ...opening, position }, 30000);
		assert.deepEqual(e.ranges().map(range => range.from), [2]);
		assert.equal(e.actions.children[0]?.children[0]?.attrs.get("aria-label"), "Another device");
	}
	e.api.receivePresence(e.view, { ...opening, position: {cursor: null} }, 30000);
	assert.equal(e.ranges().length, 0);
	assert.equal(e.actions.children.length, 1);
	e.receive({ name: 4 as unknown as string, cursor: {} as LiveEditFrame["cursor"] });
	assert.equal(e.view.state.field(e.api.field).peers.get(peer)?.cursor, undefined);
	assert.equal(e.actions.children[0]?.children[0]?.attrs.get("aria-label"), "Another device");
});

test("a base rebase maps a known remote caret through remote docChanges and never splits a pair after deletion", () => {
	const e = editor("ab😀cd", { deviceName: () => "Me" });
	e.present(peer);
	const snapshot = (baseRev: number, head: number) => e.api.receivePresence(e.view, {
		session: peer, name: "Phone", open: true, position: { baseRev, cursor: { anchor: head, head } },
	}, 30000);
	snapshot(1, 4);
	e.api.setBase(e.view, { baseRev: 2, baseText: "xab😀cd", docChanges: { from: 0, insert: "x" } });
	assert.deepEqual(e.ranges().map(range => range.from), [5]);
	e.dispatch({ changes: { from: 0, to: 2 } });
	snapshot(2, 4);
	assert.deepEqual(e.ranges().map(range => range.from), [3]);
	snapshot(2, 5);
	assert.deepEqual(e.ranges().map(range => range.from), [3]);

	const joined = editor("\uD83D-\uDE00", { deviceName: () => "Me" });
	joined.present(peer);
	joined.api.receivePresence(joined.view, {
		session: peer, open: true, name: "Phone", position: { baseRev: 1, cursor: { anchor: 1, head: 1 } },
	}, 30000);
	assert.equal(joined.ranges().length, 1);
	joined.dispatch({ changes: { from: 1, to: 2 } });
	assert.equal(joined.ranges().length, 0);
});

test("a save before the live throttle carries typing activity on the new revision without sending stale letters", () => {
	const sender = editor("ab", { deviceName: () => "Phone" });
	const receiver = editor("ab", { deviceName: () => "Me" });
	receiver.present(peer);
	receiver.api.receivePresence(receiver.view, {
		session: peer, name: "Phone", open: true, position: { baseRev: 1, cursor: { anchor: 2, head: 2 } },
	}, 30000);
	receiver.clock.advance(5000);
	const caret = () => receiver.ranges().find(range => range.widget)?.widget.toDOM(receiver.view).className;
	assert.equal(caret(), "ownsync-remote-caret");

	sender.dispatch({ changes: { from: 2, insert: "x" }, selection: { anchor: 3 }, userEvent: "input.type" });
	sender.clock.advance(20);
	sender.api.setBase(sender.view, { baseRev: 2, baseText: "abx" });
	sender.clock.advance(39);
	assert.equal(sender.edits.length, 0);
	sender.clock.advance(1);
	assert.deepEqual(sender.edits, [{
		baseRev: 2, n: 1, session: "self", name: "Phone", from: 0, to: 0, insert: "",
		cursor: { anchor: 3, head: 3 }, at: 60,
	}]);
	assert.equal(sender.paragraphs.length, 0);

	receiver.api.receiveEdit(receiver.view, { ...sender.edits[0]!, session: peer });
	assert.match(caret() ?? "", /is-active/);
	receiver.api.setBase(receiver.view, { baseRev: 2, baseText: "abx", docChanges: { from: 2, insert: "x" } });
	assert.match(caret() ?? "", /is-active/);
	assert.equal(receiver.ranges()[0]?.from, 3);
	assert.equal(receiver.indicator.hidden, true);
	receiver.clock.advance(5000);
	assert.equal(caret(), "ownsync-remote-caret");
});
