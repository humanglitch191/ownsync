import {
	Annotation, ChangeSet, StateEffect, StateField, Text, Transaction,
	type ChangeSpec, type EditorState, type Range,
} from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type ViewUpdate } from "@codemirror/view";

import { createAvatars, person, textColour, type Person } from "./avatars";
import { LIVE_MS, PRESENCE_MS } from "../core/liveTiming";

export type LiveRev = string | number;
export interface LiveSession {
	readonly session: string;
	nextN(): number;
}
type Cursor = { anchor: number; head: number; edit?: number };
type NamedFrame = { name?: string; cursor?: Cursor };
export type CursorPresence = { baseRev: LiveRev; cursor: Cursor } | { cursor: null };
export interface LiveEditFrame extends NamedFrame {
	baseRev: LiveRev;
	session: string;
	n: number;
	from: number;
	to: number;
	insert: string | null;
	block?: number | null;
}
export interface ParagraphFrame extends NamedFrame {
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
	deviceName?(): string;
	notePath?(state: EditorState): string | undefined;
	session?: LiveSession;
	onSendEdit?(frame: LiveEditFrame, view:EditorView): void;
	onSendParagraph?(frame: ParagraphFrame, view:EditorView): void;
}

const SEND = 60;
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

const surrogatePair = /[\uD800-\uDBFF][\uDC00-\uDFFF]/;

function splitsPair(doc: Text, pos: number): boolean {
	return pos > 0 && pos < doc.length &&
		surrogatePair.test(doc.sliceString(pos - 1, pos + 1));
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
type Presence = { session: string; open: boolean; name?: unknown; position?: unknown };
type PeerCursor = { baseRev: LiveRev; position: Cursor };
type Peer = {
	n: number;
	expires: number;
	activeUntil?: number;
	edit?: Timed<LiveEditFrame>;
	paragraph?: Timed<ParagraphFrame>;
	person?: Person;
	cursor?: PeerCursor;
};
const baseEffect = StateEffect.define<Base>();
const presentEffect = StateEffect.define<ReadonlySet<string>>();
const frameEffect = StateEffect.define<{ frame: Frame; expires: number; presenceExpires: number }>();
const presenceEffect = StateEffect.define<Timed<Presence> & { activityExpires: number }>();
const expireEffect = StateEffect.define<number>();

class RemoteCaret extends WidgetType {
	constructor(readonly peer: Person, readonly active: boolean) { super(); }

	ignoreEvent() { return false; }

	eq(other: RemoteCaret) {
		return this.peer.session === other.peer.session && this.peer.name === other.peer.name && this.active === other.active;
	}

	toDOM(view: EditorView) {
		const el = view.dom.ownerDocument.createElement("span");
		el.className = this.active ? "ownsync-remote-caret is-active" : "ownsync-remote-caret";
		el.style.setProperty("--ownsync-peer-colour", this.peer.colour);
		el.style.setProperty("--ownsync-peer-text", textColour(this.peer.colour));
		const name = view.dom.ownerDocument.createElement("span");
		name.textContent = this.peer.name;
		el.append(name);
		return el;
	}
}

type GhostCursor = { caret: RemoteCaret; head?: number; from: number; to: number };

const sameCursor = (a: Cursor, b?: Cursor) =>
	a.anchor === b?.anchor && a.head === b.head && a.edit === b.edit;

class Ghost extends WidgetType {
	constructor(readonly text: string, readonly cursor?: GhostCursor) { super(); }

	eq(other: Ghost) {
		const a = this.cursor, b = other.cursor;
		return this.text === other.text && (!a || !b ? a === b :
			a.head === b.head && a.from === b.from && a.to === b.to && a.caret.eq(b.caret));
	}

	toDOM(view: EditorView) {
		const el = view.dom.ownerDocument.createElement("span");
		el.className = "ownsync-live-ghost";
		el.setAttribute("aria-hidden", "true");
		const cursor = this.cursor;
		if (!cursor) el.textContent = this.text;
		else {
			const { caret, head, from, to } = cursor;
			const cuts = [...new Set([0, from, to, head ?? 0, this.text.length])].sort((a, b) => a - b);
			for (const [i, start] of cuts.entries()) {
				if (head === start) el.append(caret.toDOM(view));
				const end = cuts[i + 1];
				if (end === undefined) break;
				const chunk = view.dom.ownerDocument.createElement("span");
				chunk.textContent = this.text.slice(start, end);
				if (start >= from && end <= to) {
					chunk.className = "ownsync-remote-selection";
					chunk.style.setProperty("--ownsync-peer-colour", caret.peer.colour);
				}
				el.append(chunk);
			}
		}
		return el;
	}
}

function cursorPatch(position: Cursor, base: Text, edit?: LiveEditFrame) {
	return position.edit !== undefined && edit?.n === position.edit &&
		edit.insert !== null && edit.to <= base.length && !splitsPair(base, edit.from) && !splitsPair(base, edit.to)
		? edit : undefined;
}

// A cursor without an edit reference is in base coordinates. With one, it is in the
// base with that edit's sanitized insert applied, even though the local doc still has the old text.
function readCursor(raw: unknown, base: Text, edit?: LiveEditFrame): Cursor | undefined {
	if (!raw || typeof raw !== "object") return;
	const { anchor, head, edit: n } = raw as Partial<Cursor>;
	if (!validOffset(anchor) || !validOffset(head) || (n !== undefined && !validOffset(n))) return;
	const position = { anchor, head, edit: n };
	const patch = cursorPatch(position, base, edit);
	if (n !== undefined && !patch) return;
	const length = base.length + (patch ? patch.insert!.length - (patch.to - patch.from) : 0);
	if (anchor > length || head > length) return;
	const splits = (pos: number) => {
		if (!patch || pos <= patch.from) return splitsPair(base, pos);
		const insert = patch.insert!, offset = pos - patch.from;
		return offset < insert.length ? surrogatePair.test(insert.slice(offset - 1, offset + 1)) :
			splitsPair(base, patch.to + offset - insert.length);
	};
	if (!splits(anchor) && !splits(head)) return position;
}

function basePoint(pos: number, patch?: LiveEditFrame) {
	if (!patch || pos < patch.from) return { at: pos };
	const length = patch.insert!.length;
	if (length && pos <= patch.from + length) return { at: patch.to, offset: pos - patch.from };
	return { at: pos - length + patch.to - patch.from };
}

function cursorPoint(pos: number, patch: LiveEditFrame | undefined, changes: ChangeSet) {
	const point = basePoint(pos, patch);
	return { ...point, at: changes.mapPos(point.at, 1) };
}

function cursorWithoutEdit(cursor: PeerCursor | undefined, base: Text, edit?: LiveEditFrame) {
	if (!cursor) return;
	const patch = cursorPatch(cursor.position, base, edit);
	if (!patch) return cursor;
	return { baseRev: cursor.baseRev, position: {
		anchor: basePoint(cursor.position.anchor, patch).at, head: basePoint(cursor.position.head, patch).at,
	} };
}

function rebaseCursor(peer: Peer, before: Text, beforeChanges: ChangeSet, base: Text, changes: ChangeSet, rev: LiveRev) {
	const cursor = peer.cursor;
	if (!cursor) return;
	const { position } = cursor;
	const patch = cursorPatch(position, before, peer.edit);
	const installed = patch && before.replace(patch.from, patch.to, Text.of(patch.insert!.split("\n"))).eq(base);
	const map = (pos: number) => installed ? pos : changes.invertedDesc.mapPos(cursorPoint(pos, patch, beforeChanges).at, 1);
	const mapped = readCursor({ anchor: map(position.anchor), head: map(position.head) }, base);
	if (mapped) return { baseRev: rev, position: mapped };
}

function decorate(doc: Text, base: Text, changes: ChangeSet, rev: LiveRev, peers: ReadonlyMap<string, Peer>) {
	const ranges: Range<Decoration>[] = [];
	let clean: boolean | undefined;
	for (const { edit, paragraph, cursor, person, activeUntil } of peers.values()) {
		if (paragraph?.baseRev === rev && paragraph.block !== null) {
			const pos = changes.mapPos(Math.min(paragraph.block, base.length), 1);
			ranges.push(Decoration.line({ class: "ownsync-live-paragraph" }).range(doc.lineAt(pos).from));
		}
		let preview: LiveEditFrame | undefined;
		if (edit?.baseRev === rev && edit.insert !== null && edit.to <= base.length &&
			!splitsPair(base, edit.from) && !splitsPair(base, edit.to)) {
			clean ??= !changedRange(base, doc, changes);
			if (clean) preview = edit;
		}
		const first = preview?.insert?.split("\n", 1)[0] ?? "";
		let ghostCursor: GhostCursor | undefined;
		if (person && cursor?.baseRev === rev) {
			const { position } = cursor;
			const patch = cursorPatch(position, base, edit);
			const anchor = cursorPoint(position.anchor, patch, changes), head = cursorPoint(position.head, patch, changes);
			const caret = new RemoteCaret(person, activeUntil !== undefined);
			const from = Math.min(anchor.at, head.at), to = Math.max(anchor.at, head.at);
			if (from < to && !splitsPair(doc, from) && !splitsPair(doc, to)) ranges.push(Decoration.mark({
				class: "ownsync-remote-selection", attributes: { style: "--ownsync-peer-colour:" + person.colour },
			}).range(from, to));
			if (!splitsPair(doc, head.at) && first && patch && patch === preview) {
				const start = Math.min(position.anchor, position.head), end = Math.max(position.anchor, position.head);
				const limit = (pos: number) => Math.min(first.length, Math.max(0, pos - patch.from));
				ghostCursor = { caret, head: head.offset === undefined ? undefined : Math.min(head.offset, first.length),
					from: limit(start), to: limit(end) };
			}
			if (ghostCursor?.head === undefined && !splitsPair(doc, head.at)) ranges.push(Decoration.widget({ widget: caret, side: 2 }).range(head.at));
		}
		if (!preview) continue;
		const { from, to, insert } = preview;
		if (from < to && !insert!.includes("\n")) {
			ranges.push(Decoration.mark({ class: "ownsync-live-deleted" }).range(from, to));
		}
		if (first) ranges.push(Decoration.widget({ widget: new Ghost(first, ghostCursor), side: 1 }).range(to));
	}
	return Decoration.set(ranges, true);
}

function accept(peers: Map<string, Peer>, present: ReadonlySet<string>, frame: Frame, expires: number, presenceExpires: number, base: Text, rev: LiveRev) {
	const session = frame?.session;
	if (!session || !present.has(session) || !validRev(frame.baseRev) || !validOffset(frame.n)) return;
	const previous = peers.get(session);
	if (previous && previous.n >= frame.n) return;
	const edit = "insert" in frame;
	const { block } = frame;
	if ((edit && (!validOffset(frame.from) || !validOffset(frame.to) || frame.to < frame.from ||
		(frame.insert !== null && typeof frame.insert !== "string"))) ||
		(block !== undefined && block !== null && !validOffset(block))) return;

	const peer: Peer = { ...previous, n: frame.n, expires: presenceExpires };
	const { baseRev, n } = frame;
	if (edit) {
		peer.activeUntil = expires;
		const insert = frame.insert === null ? null : cleanInsert(frame.insert);
		if (insert === "" && frame.from === frame.to) delete peer.edit;
		else peer.edit = { baseRev, session, n, from: frame.from, to: frame.to, insert, expires };
	}
	if (block === null) delete peer.paragraph;
	else if (block !== undefined) peer.paragraph = { baseRev, session, n, block, expires };
	if (frame.name !== undefined) peer.person = person(session, frame.name);
	if (baseRev === rev && frame.cursor !== undefined) {
		const position = readCursor(frame.cursor, base, peer.edit?.baseRev === rev ? peer.edit : undefined);
		if (position) {
			if (!sameCursor(position, previous?.cursor?.position)) peer.activeUntil = expires;
			peer.cursor = { baseRev, position };
		}
	}
	if (peer.cursor?.position.edit !== undefined && peer.cursor.position.edit !== peer.edit?.n)
		peer.cursor = cursorWithoutEdit(peer.cursor, base, previous?.edit);
	peers.set(session, peer);
}

export function createLiveLetters(config: LiveLettersConfig) {
	const clock = config.clock ?? defaultClock;
	const session = config.session ?? defaultLiveSession;
	const field = StateField.define({
		create: state => ({
			note: config.notePath?.(state), rev: config.baseRev, base: state.doc, changes: ChangeSet.empty(state.doc.length),
			present: new Set<string>() as ReadonlySet<string>,
			peers: new Map<string, Peer>(), decorations: Decoration.none,
		}),
		update(prev, tr) {
			const note = config.notePath?.(tr.state);
			if (note !== prev.note) return {
				note, rev: config.baseRev, base: tr.newDoc, changes: ChangeSet.empty(tr.newDoc.length),
				present: new Set<string>(), peers: new Map<string, Peer>(), decorations: Decoration.none,
			};
			if (!tr.docChanged && !tr.effects.length) return prev;
			let { rev, base, changes, present, peers } = prev;
			if (tr.docChanged) changes = changes.compose(tr.changes);
			if (tr.effects.length) peers = new Map(peers);
			for (const effect of tr.effects) {
				if (effect.is(baseEffect)) {
					const before = base, beforeChanges = changes;
					rev = effect.value.baseRev;
					base = Text.of(effect.value.baseText.split(/\r\n?|\n/));
					// A host save with remaining unsaved text is off the typing path.
					const replacement = ChangeSet.of({ from: 0, to: base.length, insert: tr.newDoc }, base.length);
					const diff = changedRange(base, tr.newDoc, replacement);
					changes = ChangeSet.of(diff ? {
						from: diff.from, to: diff.to, insert: tr.newDoc.slice(diff.start, diff.end),
					} : [], base.length);
					for (const [id, peer] of peers) peers.set(id, {
						n: peer.n, expires: peer.expires, person: peer.person, activeUntil: peer.activeUntil,
						paragraph: peer.paragraph?.baseRev === rev ? peer.paragraph : undefined,
						cursor: rebaseCursor(peer, before, beforeChanges, base, changes, rev),
					});
				} else if (effect.is(presentEffect)) {
					present = effect.value;
					for (const id of peers.keys()) if (!present.has(id)) peers.delete(id);
				} else if (effect.is(presenceEffect)) {
					const { session: id, open, name, position, expires, activityExpires } = effect.value;
					if (!open) {
						peers.delete(id);
						present = new Set([...present].filter(session => session !== id));
					} else if (present.has(id)) {
						const previous = peers.get(id);
						const payload = position as { baseRev?: unknown; cursor?: unknown } | undefined;
						const clear = payload?.cursor === null;
						const next = payload?.baseRev === rev ? readCursor(payload.cursor, base) : undefined;
						const activeUntil = clear ? undefined :
							next && !sameCursor(next, previous?.cursor?.position) ? activityExpires : previous?.activeUntil;
						peers.set(id, {
							...previous, n: previous?.n ?? -1, expires, activeUntil, person: person(id, name),
							cursor: clear ? undefined : next ? { baseRev: rev, position: next } : previous?.cursor,
						});
					}
				} else if (effect.is(frameEffect)) {
					accept(peers, present, effect.value.frame, effect.value.expires, effect.value.presenceExpires, base, rev);
				} else if (effect.is(expireEffect)) {
					const remaining = new Set(present);
					present = remaining;
					for (const [id, peer] of peers) {
						if (peer.expires <= effect.value) {
							remaining.delete(id);
							peers.delete(id);
							continue;
						}
						const edit = peer.edit && peer.edit.expires > effect.value ? peer.edit : undefined;
						const paragraph = peer.paragraph && peer.paragraph.expires > effect.value ? peer.paragraph : undefined;
						const activeUntil = peer.activeUntil !== undefined && peer.activeUntil > effect.value ? peer.activeUntil : undefined;
						const cursor = edit ? peer.cursor : cursorWithoutEdit(peer.cursor, base, peer.edit);
						peers.set(id, { ...peer, edit, paragraph, cursor, activeUntil });
					}
				}
			}
			return { note, rev, base, changes, present, peers, decorations: decorate(tr.newDoc, base, changes, rev, peers) };
		},
		provide: f => EditorView.decorations.from(f, state => state.decorations),
	});

	const plugin = ViewPlugin.fromClass(class {
		private blocked = false;
		private edit = false;
		private acknowledgedEdit = false;
		private paragraph = false;
		private clear = false;
		private sent?: LiveEditFrame;
		private sentChanges?: ChangeSet;
		private typing = false;
		private sentCursor?: Cursor;
		private readonly avatars = createAvatars(id => this.reveal(id));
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
			const before = update.startState.field(field), after = update.state.field(field);
			for (const tr of update.transactions) {
				if (tr.effects.some(effect => effect.is(baseEffect)) || before.note !== after.note) {
					this.blocked = false;
					const sameNote = before.note === after.note;
					// A fast save can consume a pending patch before the send timer fires.
					// Keep its activity in the new revision without sending the old patch.
					this.acknowledgedEdit = sameNote && (this.acknowledgedEdit ||
						(!!config.deviceName && this.edit && !this.view.composing));
					this.edit = sameNote && this.edit && this.view.composing;
					// Opening presence can go out before Obsidian has bound this editor to a revision.
					this.paragraph = !!config.deviceName && !validRev(before.rev) && validRev(after.rev);
					this.clear = false;
					this.sent = this.sentChanges = this.sentCursor = undefined;
					this.typing = false;
					this.block = null;
				} else if (tr.docChanged) {
					const typed = !tr.annotation(remoteChangeAnnotation) && !tr.annotation(Transaction.remote) &&
						["input", "delete", "move", "undo", "redo"].some(event => tr.isUserEvent(event));
					this.typing ||= typed && !this.blocked;
					if (typed) this.edit ||= !this.blocked;
					else {
						this.blocked = true;
						this.edit = false;
					}
				}
				if (tr.selection && !tr.annotation(remoteChangeAnnotation) && !tr.annotation(Transaction.remote) &&
					!tr.startState.selection.eq(tr.newSelection)) {
					this.paragraph = true;
					this.typing ||= tr.docChanged;
				}
			}
			this.schedule();
			if (before.peers !== after.peers) this.refresh();
		}

		clearParagraph() {
			this.paragraph = false;
			this.clear = this.block !== null;
			this.schedule();
		}

		private schedule() {
			if (this.sendTimer || (!this.edit && !this.acknowledgedEdit && !this.paragraph && !this.clear)) return;
			this.sendTimer = { id: clock.setTimeout(() => {
				this.sendTimer = undefined;
				if (!this.view.composing) this.flush();
				else this.schedule();
			}, SEND) };
		}

		private cursor(changes: ChangeSet, edit?: LiveEditFrame): Cursor {
			const { doc, selection: { main } } = this.view.state;
			if (edit && edit.insert !== null) {
				const { insert } = edit;
				const end = edit.from + insert.length;
				const adjustment = cleanInsert(insert)!.length - insert.length;
				const offset = (pos: number) => pos <= edit.from ? pos : pos >= end
					? pos + adjustment
					: edit.from + cleanInsert(doc.sliceString(edit.from, pos))!.length;
				return { anchor: offset(main.anchor), head: offset(main.head), edit: edit.n };
			}
			const inverse = changes.invertedDesc;
			return { anchor: inverse.mapPos(main.anchor, 1), head: inverse.mapPos(main.head, 1) };
		}

		private reveal(id: string) {
			const { peers, base, changes, rev } = this.view.state.field(field);
			const peer = peers.get(id), cursor = peer?.cursor;
			if (cursor?.baseRev !== rev) return;
			const patch = cursorPatch(cursor.position, base, peer?.edit);
			const { at } = cursorPoint(cursor.position.head, patch, changes);
			if (splitsPair(this.view.state.doc, at)) return;
			this.view.dispatch({ effects: EditorView.scrollIntoView(at, { y: "center" }) });
		}

		private flush() {
			const { doc, selection } = this.view.state;
			const { base, rev, changes } = this.view.state.field(field);
			const sequence = () => ({ session: session.session, n: session.nextN(), baseRev: rev });
			const name = config.deviceName?.();
			let edit: LiveEditFrame | undefined, paragraph: ParagraphFrame | undefined;
			if (this.edit || this.acknowledgedEdit) {
				const acknowledged = this.acknowledgedEdit;
				const diff = this.edit ? changedRange(base, doc, changes) : undefined;
				this.edit = this.acknowledgedEdit = false;
				const patch = diff ? {
					from: diff.from, to: diff.to,
					insert: limitedInsert(doc.sliceString(diff.start, Math.min(diff.end, diff.start + 2 * LIMIT + 1))),
				} : { from: 0, to: 0, insert: "" };
				if (acknowledged || ((diff || this.sent) && (!this.sent || patch.insert === null ||
					this.sent.insert !== patch.insert || this.sent.from !== patch.from || this.sent.to !== patch.to))) {
					edit = { ...sequence(), ...patch };
					this.sent = diff ? edit : undefined;
					this.sentChanges = changes;
					if (name !== undefined) {
						edit.name = name;
						edit.cursor = this.sentCursor = this.cursor(changes, this.sent);
					}
				}
			}
			if (this.clear || (this.paragraph && this.view.hasFocus)) {
				const block = this.clear ? null : base.lineAt(changes.invertedDesc.mapPos(selection.main.head, -1)).from;
				const cursor = name !== undefined && !this.clear && !this.typing
					? this.cursor(changes, changes === this.sentChanges ? this.sent : undefined) : undefined;
				const moved = cursor && !sameCursor(cursor, this.sentCursor);
				if (block !== this.block || moved) {
					this.block = block;
					if (edit && name !== undefined) edit.block = block;
					else {
						const named = name === undefined ? {} : { name, ...(cursor && { cursor }) };
						if (cursor) this.sentCursor = cursor;
						paragraph = { ...sequence(), block, ...named };
					}
				}
			}
			if (edit) config.onSendEdit?.(edit, this.view);
			if (paragraph) config.onSendParagraph?.(paragraph, this.view);
			this.paragraph = this.clear = this.typing = false;
		}

		private refresh() {
			let typing = false;
			let next = Infinity;
			const people: Person[] = [];
			for (const { edit, paragraph, person, activeUntil, expires } of this.view.state.field(field).peers.values()) {
				next = Math.min(next, expires);
				if (edit) {
					typing = true;
					next = Math.min(next, edit.expires);
				}
				if (paragraph) next = Math.min(next, paragraph.expires);
				if (person) people.push(person);
				if (activeUntil !== undefined) next = Math.min(next, activeUntil);
			}
			if (config.deviceName) {
				const container = this.view.dom.closest<HTMLElement>('.workspace-leaf-content[data-type="markdown"]');
				if (container && people.length) this.avatars.show(container, people);
				else this.avatars.clear();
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
			this.avatars.clear();
			this.indicator.remove();
		}
	});

	const receive = (view: EditorView, frame: Frame, expires = clock.now() + LIVE_MS, presenceExpires = expires - LIVE_MS + PRESENCE_MS) =>
		view.dispatch({ effects: frameEffect.of({ frame, expires, presenceExpires }) });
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
		receiveEdit: (view: EditorView, frame: LiveEditFrame, expires?: number, presenceExpires?: number) => receive(view, frame, expires, presenceExpires),
		receiveParagraph: (view: EditorView, frame: ParagraphFrame, expires?: number, presenceExpires?: number) => receive(view, frame, expires, presenceExpires),
		receivePresence(view: EditorView, presence: Presence, expires: number, activityExpires = clock.now() + LIVE_MS) {
			if (presence.session !== session.session)
				view.dispatch({ effects: presenceEffect.of({ ...presence, expires, activityExpires }) });
		},
		presenceCursor(view: EditorView): CursorPresence | undefined {
			const state = view.state.field(field, false);
			if (!state || !validRev(state.rev) || view.composing) return;
			const { anchor, head } = view.state.selection.main;
			const inverse = state.changes.invertedDesc;
			return { baseRev: state.rev, cursor: { anchor: inverse.mapPos(anchor, 1), head: inverse.mapPos(head, 1) } };
		},
		clearParagraph: (view: EditorView) => view.plugin(plugin)?.clearParagraph(),
	};
}

export type LiveLettersHandle = ReturnType<typeof createLiveLetters>;
