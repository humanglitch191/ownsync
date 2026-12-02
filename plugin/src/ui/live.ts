import {
	Annotation, ChangeSet, StateEffect, StateField, Text, Transaction,
	type ChangeSpec, type Range,
} from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type ViewUpdate } from "@codemirror/view";

export type LiveRev = string | number;
export interface LiveSession {
	readonly session: string;
	nextN(): number;
}
export interface LiveEditFrame {
	baseRev: LiveRev;
	session: string;
	n: number;
	from: number;
	to: number;
	insert: string | null;
}
export interface ParagraphFrame {
	baseRev: LiveRev;
	block: number | null;
	session: string;
	n: number;
}
export interface LiveClock {
	now(): number;
	setTimeout(fn: () => void, ms: number): unknown;
	clearTimeout(id: unknown): void;
}
export interface LiveLettersConfig {
	baseRev: LiveRev;
	clock?: LiveClock;
	session?: LiveSession;
	onSendEdit?(frame: LiveEditFrame, view:EditorView): void;
	onSendParagraph?(frame: ParagraphFrame, view:EditorView): void;
}

const SEND = 60;
const FADE = 5000;
const LIMIT = 500;
const defaultClock: LiveClock = {
	now: () => Date.now(),
	setTimeout: (fn, ms) => window.setTimeout(fn, ms),
	clearTimeout: id => window.clearTimeout(id as number),
};

const validOffset = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const validRev = (value: unknown): value is LiveRev =>
	typeof value === "string" ? value.length > 0 : Number.isSafeInteger(value);

export function createLiveSession(session: string = crypto.randomUUID()): LiveSession {
	let n = 0;
	return { session, nextN: () => ++n };
}

export const defaultLiveSession = createLiveSession();
export const remoteChangeAnnotation = Annotation.define<boolean>();

function limitedInsert(text: string): string | null {
	let count = 0;
	const characters = text[Symbol.iterator]();
	while (!characters.next().done) if (++count > LIMIT) return null;
	return text;
}

const unsafeLiveCharacters = new RegExp(
	String.raw`[${String.fromCharCode(0)}-${String.fromCharCode(8)}\v\f${String.fromCharCode(14)}-${String.fromCharCode(31)}\x7f-\x9f\p{Cs}]|(?![\u200C\u200D])\p{Cf}`,
	"gu",
);

export function stripUnsafeLiveCharacters(text: string): string {
	return text.replace(unsafeLiveCharacters, "");
}

function cleanInsert(text: string): string | null {
	const limited = limitedInsert(text);
	return limited === null ? null : stripUnsafeLiveCharacters(limited.replace(/\r\n?|[\u2028\u2029]/g, "\n"));
}

function splitsPair(doc: Text, pos: number): boolean {
	return pos > 0 && pos < doc.length &&
		/[\uD800-\uDBFF][\uDC00-\uDFFF]/.test(doc.sliceString(pos - 1, pos + 1));
}

// Trim only within changed ranges. The untouched gap between two edits may be the entire note.
function changedRange(base: Text, doc: Text, changes: ChangeSet) {
	let range: { from: number; to: number; start: number; end: number } | undefined;
	changes.iterChangedRanges((from, to, start, end) => {
		const before = start === end ? "" : base.sliceString(from, to);
		const after = from === to ? "" : doc.sliceString(start, end);
		if (to - from === end - start && before === after) return;
		let prefix = 0;
		while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
		let suffix = 0;
		while (suffix < before.length - prefix && suffix < after.length - prefix &&
			before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
		from += prefix;
		start += prefix;
		to -= suffix;
		end -= suffix;
		// Undo and replacement transactions may cut through a UTF-16 pair.
		if (splitsPair(base, from) || splitsPair(doc, start)) { from--; start--; }
		if (splitsPair(base, to) || splitsPair(doc, end)) { to++; end++; }
		range = range ? { ...range, to, end } : { from, to, start, end };
	});
	return range;
}

type Base = { baseRev: LiveRev; baseText: string };
type Frame = LiveEditFrame | ParagraphFrame;
type Timed<T> = T & { expires: number };
type Peer = {
	n: number;
	edit?: Timed<LiveEditFrame>;
	paragraph?: Timed<ParagraphFrame>;
};
const baseEffect = StateEffect.define<Base>();
const presentEffect = StateEffect.define<ReadonlySet<string>>();
const frameEffect = StateEffect.define<{ frame: Frame; now: number }>();
const expireEffect = StateEffect.define<number>();

class Ghost extends WidgetType {
	constructor(readonly text: string) { super(); }

	eq(other: Ghost) { return this.text === other.text; }

	toDOM(view: EditorView) {
		const el = view.dom.ownerDocument.createElement("span");
		el.className = "ownsync-live-ghost";
		el.setAttribute("aria-hidden", "true");
		el.textContent = this.text;
		return el;
	}
}

function decorate(doc: Text, base: Text, changes: ChangeSet, rev: LiveRev, peers: ReadonlyMap<string, Peer>) {
	const ranges: Range<Decoration>[] = [];
	let clean: boolean | undefined;
	for (const { edit, paragraph } of peers.values()) {
		if (paragraph?.baseRev === rev && paragraph.block !== null) {
			const pos = changes.mapPos(Math.min(paragraph.block, base.length), 1);
			ranges.push(Decoration.line({ class: "ownsync-live-paragraph" }).range(doc.lineAt(pos).from));
		}
		if (!edit || edit.baseRev !== rev || edit.insert === null) continue;
		clean ??= !changedRange(base, doc, changes);
		if (!clean) continue;
		const { from, to, insert } = edit;
		if (to > doc.length || splitsPair(doc, from) || splitsPair(doc, to)) continue;
		const first = insert.split("\n", 1)[0]!;
		if (from < to && !insert.includes("\n")) {
			ranges.push(Decoration.mark({ class: "ownsync-live-deleted" }).range(from, to));
		}
		if (first) ranges.push(Decoration.widget({ widget: new Ghost(first), side: 1 }).range(to));
	}
	return Decoration.set(ranges, true);
}

function accept(peers: Map<string, Peer>, present: ReadonlySet<string>, frame: Frame, now: number) {
	const session = frame?.session;
	if (!session || !present.has(session) || !validRev(frame.baseRev) || !validOffset(frame.n)) return;
	const previous = peers.get(session);
	if (previous && previous.n >= frame.n) return;
	const edit = "insert" in frame;
	if (edit ? !validOffset(frame.from) || !validOffset(frame.to) || frame.to < frame.from ||
		(frame.insert !== null && typeof frame.insert !== "string")
		: frame.block !== null && !validOffset(frame.block)) return;

	const peer: Peer = { ...previous, n: frame.n };
	const { baseRev, n } = frame;
	const expires = now + FADE;
	if (edit) {
		const insert = frame.insert === null ? null : cleanInsert(frame.insert);
		if (insert === "" && frame.from === frame.to) delete peer.edit;
		else peer.edit = { baseRev, session, n, from: frame.from, to: frame.to, insert, expires };
	} else if (frame.block === null) delete peer.paragraph;
	else peer.paragraph = { baseRev, session, n, block: frame.block, expires };
	peers.set(session, peer);
}

export function createLiveLetters(config: LiveLettersConfig) {
	const clock = config.clock ?? defaultClock;
	const session = config.session ?? defaultLiveSession;
	const field = StateField.define({
		create: state => ({
			rev: config.baseRev, base: state.doc, changes: ChangeSet.empty(state.doc.length),
			present: new Set<string>() as ReadonlySet<string>,
			peers: new Map<string, Peer>(), decorations: Decoration.none,
		}),
		update(prev, tr) {
			if (!tr.docChanged && !tr.effects.length) return prev;
			let { rev, base, changes, present, peers } = prev;
			if (tr.docChanged) changes = changes.compose(tr.changes);
			if (tr.effects.length) peers = new Map(peers);
			for (const effect of tr.effects) {
				if (effect.is(baseEffect)) {
					rev = effect.value.baseRev;
					base = Text.of(effect.value.baseText.split(/\r\n?|\n/));
					// A host save with remaining unsaved text is off the typing path.
					const replacement = ChangeSet.of({ from: 0, to: base.length, insert: tr.newDoc }, base.length);
					const diff = changedRange(base, tr.newDoc, replacement);
					changes = ChangeSet.of(diff ? {
						from: diff.from, to: diff.to, insert: tr.newDoc.slice(diff.start, diff.end),
					} : [], base.length);
					for (const [id, peer] of peers) peers.set(id, {
						n: peer.n, paragraph: peer.paragraph?.baseRev === rev ? peer.paragraph : undefined,
					});
				} else if (effect.is(presentEffect)) {
					present = effect.value;
					for (const id of peers.keys()) if (!present.has(id)) peers.delete(id);
				} else if (effect.is(frameEffect)) {
					accept(peers, present, effect.value.frame, effect.value.now);
				} else if (effect.is(expireEffect)) {
					for (const [id, peer] of peers) {
						const edit = peer.edit && peer.edit.expires > effect.value ? peer.edit : undefined;
						const paragraph = peer.paragraph && peer.paragraph.expires > effect.value ? peer.paragraph : undefined;
						peers.set(id, { ...peer, edit, paragraph });
					}
				}
			}
			return { rev, base, changes, present, peers, decorations: decorate(tr.newDoc, base, changes, rev, peers) };
		},
		provide: f => EditorView.decorations.from(f, state => state.decorations),
	});

	const plugin = ViewPlugin.fromClass(class {
		private blocked = false;
		private edit = false;
		private paragraph = false;
		private clear = false;
		private sent?: { from: number; to: number; insert: string | null };
		private block: number | null = null;
		private sendTimer?: { id: unknown };
		private expiry?: { id: unknown; at: number };
		private readonly indicator: HTMLElement;

		constructor(private readonly view: EditorView) {
			this.indicator = view.dom.ownerDocument.createElement("div");
			this.indicator.className = "ownsync-live-indicator";
			this.indicator.setAttribute("role", "status");
			this.indicator.hidden = true;
			view.dom.append(this.indicator);
			this.refresh();
		}

		update(update: ViewUpdate) {
			for (const tr of update.transactions) {
				if (tr.effects.some(effect => effect.is(baseEffect))) {
					this.blocked = false;
					this.edit = this.edit && this.view.composing;
					this.paragraph = this.clear = false;
					this.sent = undefined;
					this.block = null;
				} else if (tr.docChanged) {
					const typed = !tr.annotation(remoteChangeAnnotation) && !tr.annotation(Transaction.remote) &&
						["input", "delete", "move", "undo", "redo"].some(event => tr.isUserEvent(event));
					if (typed) this.edit ||= !this.blocked;
					else {
						this.blocked = true;
						this.edit = false;
					}
				}
				if (tr.selection && !tr.annotation(remoteChangeAnnotation) && !tr.annotation(Transaction.remote) &&
					!tr.startState.selection.eq(tr.newSelection)) this.paragraph = true;
			}
			this.schedule();
			if (update.startState.field(field).peers !== update.state.field(field).peers) this.refresh();
		}

		clearParagraph() {
			this.paragraph = false;
			this.clear = this.block !== null;
			this.schedule();
		}

		private schedule() {
			if (this.sendTimer || (!this.edit && !this.paragraph && !this.clear)) return;
			this.sendTimer = { id: clock.setTimeout(() => {
				this.sendTimer = undefined;
				if (!this.view.composing) this.flush();
				else this.schedule();
			}, SEND) };
		}

		private flush() {
			const { doc, selection } = this.view.state;
			const { base, rev, changes } = this.view.state.field(field);
			const sequence = () => ({ session: session.session, n: session.nextN(), baseRev: rev });
			if (this.edit) {
				this.edit = false;
				const diff = changedRange(base, doc, changes);
				const patch = diff ? {
					from: diff.from, to: diff.to,
					insert: limitedInsert(doc.sliceString(diff.start, Math.min(diff.end, diff.start + 2 * LIMIT + 1))),
				} : { from: 0, to: 0, insert: "" };
				if ((diff || this.sent) && (!this.sent || patch.insert === null ||
					this.sent.insert !== patch.insert || this.sent.from !== patch.from || this.sent.to !== patch.to)) {
					this.sent = diff ? patch : undefined;
					config.onSendEdit?.({ ...sequence(), ...patch },this.view);
				}
			}
			if (this.clear || (this.paragraph && this.view.hasFocus)) {
				const block = this.clear ? null : base.lineAt(changes.invertedDesc.mapPos(selection.main.head, -1)).from;
				if (block !== this.block) {
					this.block = block;
					config.onSendParagraph?.({ ...sequence(), block },this.view);
				}
			}
			this.paragraph = this.clear = false;
		}

		private refresh() {
			let typing = false;
			let next = Infinity;
			for (const { edit, paragraph } of this.view.state.field(field).peers.values()) {
				if (edit) {
					typing = true;
					next = Math.min(next, edit.expires);
				}
				if (paragraph) next = Math.min(next, paragraph.expires);
			}
			const text = typing ? "Typing…" : "";
			if (this.indicator.textContent !== text) this.indicator.textContent = text;
			this.indicator.hidden = !text;
			if (this.expiry?.at === next) return;
			if (this.expiry) clock.clearTimeout(this.expiry.id);
			this.expiry = Number.isFinite(next) ? { at: next, id: clock.setTimeout(() => {
				this.expiry = undefined;
				this.view.dispatch({ effects: expireEffect.of(clock.now()) });
			}, Math.max(0, next - clock.now())) } : undefined;
		}

		destroy() {
			if (this.sendTimer) clock.clearTimeout(this.sendTimer.id);
			if (this.expiry) clock.clearTimeout(this.expiry.id);
			this.indicator.remove();
		}
	});

	const receive = (view: EditorView, frame: Frame) => view.dispatch({ effects: frameEffect.of({ frame, now: clock.now() }) });
	return {
		field,
		extension: [field, plugin] as const,
		setBase(view: EditorView, payload: Base & { docChanges?: ChangeSpec }) {
			if (!validRev(payload.baseRev)) return;
			view.dispatch({
				changes: payload.docChanges,
				effects: baseEffect.of(payload),
				annotations: [remoteChangeAnnotation.of(true), Transaction.remote.of(true), Transaction.addToHistory.of(false)],
			});
		},
		setPresent(view: EditorView, sessions: Iterable<string>) {
			const present = new Set(sessions);
			present.delete(session.session);
			view.dispatch({ effects: presentEffect.of(present) });
		},
		receiveEdit: (view: EditorView, frame: LiveEditFrame) => receive(view, frame),
		receiveParagraph: (view: EditorView, frame: ParagraphFrame) => receive(view, frame),
		clearParagraph: (view: EditorView) => view.plugin(plugin)?.clearParagraph(),
	};
}

export type LiveLettersHandle = ReturnType<typeof createLiveLetters>;
