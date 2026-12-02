import type { List, Result } from "./flow";

/** Typing found after a crash. `change` moves with every keystroke that was kept, so a stale choice is refused. */
export interface Unsaved {
	session: string;
	change: number;
	name: string;
	path: string | null;
	saved: string;
	text: string;
	missing?: string;
	damaged?: boolean;
}

export interface UnsavedHost {
	offers(): readonly Unsaved[];
	restore(offer: Unsaved): Promise<Result>;
	copy(offer: Unsaved): Promise<Result>;
	discard(offer: Unsaved): Promise<Result>;
}

export const unsavedList = (host: UnsavedHost): List<Unsaved> => ({
	title: "Unsaved typing",
	empty: "No unsaved typing.",
	load: async () => host.offers(),
	key: o => JSON.stringify([o.session, o.change, o.name, o.path, o.saved, o.text, o.missing ?? "", !!o.damaged]),
	name: o => o.name,
	detail: o => (o.damaged
		? "Damaged copy. Copy what you need, then discard."
		: (o.path ?? "Note no longer exists. Restoring makes a new note.")) + " · " + o.saved,
	preview: async o => o.missing ?? o.text,
	each: [
		{ label: () => "Copy", run: ([o]) => host.copy(o!), done: "Copied." },
		{
			label: () => "Discard",
			ask: () => "Discard this unsaved typing? This can't be undone.",
			run: ([o]) => host.discard(o!),
			done: "Discarded.",
			kind: "danger",
		},
		{
			label: ([o]) => o?.path === null ? "Restore as a new note" : "Restore",
			when: ([o]) => !o?.damaged,
			run: ([o]) => host.restore(o!),
			done: "Restored. The text before it stays in History.",
			kind: "primary",
		},
	],
});
