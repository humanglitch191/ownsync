import type { List, Result } from "./flow";

/** Typing found after a crash. `change` moves with every keystroke that was kept, so a stale choice is refused. */
export interface Unsaved {
	session: string;
	change: number;
	name: string;
	path: string | null;
	saved: string;
	text: string;
	damaged?: boolean;
	unverified?: boolean;
}

interface UnsavedHost {
	offers(): readonly Unsaved[];
	restore(offer: Unsaved): Promise<Result>;
	discard(offer: Unsaved): Promise<Result>;
}

export const unsavedList = (host: UnsavedHost): List<Unsaved> => ({
	title: "Unsaved typing",
	empty: "No unsaved typing.",
	load: async () => host.offers(),
	key: o => JSON.stringify([o.session, o.change, o.name, o.path, o.saved, o.text, !!o.damaged, !!o.unverified]),
	name: o => o.name,
	detail: o => (o.unverified
		? "We couldn’t verify the original note. Copy the text you need into a new note."
		: o.damaged
		? "Damaged copy. Copy what you need, then discard."
		: (o.path ?? "Note no longer exists. Restoring makes a new note.")) + " · " + o.saved,
	preview: async o => o.text,
	selectablePreview: true,
	each: [
		{
			label: () => "Discard",
			ask: () => "Discard this unsaved typing? This can't be undone.",
			run: ([o]) => host.discard(o!),
			done: "Discarded.",
			kind: "danger",
		},
		{
			label: ([o]) => o?.path === null ? "Restore as a new note" : "Restore",
			when: ([o]) => !!o && !o.damaged && !o.unverified,
			run: async ([o]) => !o || o.damaged || o.unverified ? "changed" : host.restore(o),
			done: "Restore queued. Your text will appear after sync. The previous version stays in History.",
			kind: "primary",
		},
	],
});
