import { Modal, type App } from "obsidian";
import { Flow, type List, type Page, type Result } from "./flow";
import { ListModal, type Tab } from "./listModal";

export interface HistoryVersion {
	id: string;
	label: string;
	source?: string;
	size?: string;
	expires?: string;
	clash?: boolean;
	current?: boolean;
	restorable: boolean;
}

export interface DeletedItem {
	id: string;
	name: string;
	deleted: string;
	size?: string;
	expires?: string;
	clash?: boolean;
	restorable: boolean;
}

export interface SnapshotSummary {
	id: string;
	label: string;
	count?: string;
	size?: string;
	expires?: string;
	limit?: string;
	restorable: boolean;
}

export interface SnapshotNote {
	id: string;
	path: string;
	size?: string;
}

export interface RecoveryHost {
	history(cursor?: string): Promise<Page<HistoryVersion>>;
	previewVersion(v: HistoryVersion): Promise<string | undefined>;
	restoreVersion(v: HistoryVersion): Promise<Result>;
	deleted(cursor?: string): Promise<Page<DeletedItem>>;
	previewDeleted(d: DeletedItem): Promise<string | undefined>;
	restoreDeleted(d: DeletedItem): Promise<Result>;
	snapshots(cursor?: string): Promise<Page<SnapshotSummary>>;
	snapshotNotes(s: SnapshotSummary, cursor?: string): Promise<Page<SnapshotNote>>;
	previewSnapshotNote(s: SnapshotSummary, n: SnapshotNote): Promise<string | undefined>;
	restoreSnapshot(s: SnapshotSummary): Promise<Result>;
}

const join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(" · ");

export const historyList = (host: Pick<RecoveryHost,'history'|'previewVersion'|'restoreVersion'>): List<HistoryVersion> => ({
	title: "History",
	empty: "No saved versions yet.",
	load: c => host.history(c),
	key: v => JSON.stringify([v.id, v.label, !!v.current, !!v.clash, v.restorable]),
	name: v => v.label,
	detail: v => join(
		v.current ? "Current" : undefined,
		v.clash ? "Unresolved clash" : undefined,
		v.source,
		v.size,
		v.expires,
	),
	preview: v => host.previewVersion(v),
	each: [{
		label: () => "Restore",
		when: ([v]) => !!v?.restorable && !v.current,
		ask: ([v]) => `Restore "${v!.label}"? The note's newest text is kept before restoring.`,
		run: ([v]) => host.restoreVersion(v!),
		done: "Restored. The note's newest text was kept.",
		kind: "primary",
	}],
});

export const deletedList = (host: Pick<RecoveryHost,'deleted'|'previewDeleted'|'restoreDeleted'>): List<DeletedItem> => ({
	title: "Recently deleted",
	empty: "No recently deleted items.",
	load: c => host.deleted(c),
	key: d => JSON.stringify([d.id, d.name, d.deleted, !!d.clash, d.restorable]),
	name: d => d.name,
	detail: d => join(
		d.clash ? "Unresolved clash copy" : undefined,
		d.deleted,
		d.size,
		d.expires,
	),
	preview: d => host.previewDeleted(d),
	each: [{
		label: () => "Restore",
		when: ([d]) => !!d?.restorable,
		ask: ([d]) => `Restore "${d!.name}"? If another item already has this name, it gets a new name.`,
		run: ([d]) => host.restoreDeleted(d!),
		done: "Restored.",
		kind: "primary",
	}],
});

const restoreSnapshotAction = (host: RecoveryHost, s?: SnapshotSummary) => ({
	label: () => s ? "Restore snapshot" : "Restore",
	when: (items: readonly { restorable?: boolean }[]) => s ? s.restorable : !!items[0]?.restorable,
	ask: (items: readonly SnapshotSummary[]) => {
		const x = s ?? items[0]!;
		return `Restore all items from "${x.label}"?${x.limit ? " " + x.limit : ""}`;
	},
	run: (items: readonly SnapshotSummary[]) => host.restoreSnapshot(s ?? items[0]!),
	done: "Snapshot restored.",
	kind: "primary" as const,
});

export const snapshotNotesList = (
	host: RecoveryHost,
	s: SnapshotSummary,
	back: () => List<SnapshotSummary>,
): List<SnapshotNote> => ({
	title: s.label,
	empty: "No items in this snapshot.",
	load: c => host.snapshotNotes(s, c),
	key: n => JSON.stringify([n.id, n.path]),
	name: n => n.path.split("/").pop()!,
	detail: n => join(n.path, n.size),
	preview: n => host.previewSnapshotNote(s, n),
	back: back as () => List<unknown>,
	each: [],
	all: [restoreSnapshotAction(host, s) as never],
});

export const snapshotsList = (host: RecoveryHost): List<SnapshotSummary> => ({
	title: "Snapshots",
	empty: "No snapshots yet.",
	load: c => host.snapshots(c),
	key: s => JSON.stringify([s.id, s.label, s.limit ?? "", s.restorable]),
	name: s => s.label,
	detail: s => join(s.count, s.size, s.expires, s.limit),
	open: { label: "Browse", list: s => snapshotNotesList(host, s, () => snapshotsList(host)) as List<unknown> },
	each: [restoreSnapshotAction(host)],
});

export const recoveryTabs = (host: RecoveryHost): readonly Tab<unknown>[] => [
	{ label: "History", list: () => historyList(host) as List<unknown> },
	{ label: "Recently deleted", list: () => deletedList(host) as List<unknown> },
	{ label: "Snapshots", list: () => snapshotsList(host) as List<unknown> },
];

export const createRecoveryFlow = (host: RecoveryHost, tell: (msg: string) => void): Flow<unknown> =>
	new Flow(historyList(host) as List<unknown>, tell);

export const recoveryModal = (app: App, flow: Flow<unknown>, host: RecoveryHost): Modal =>
	new ListModal(app, flow, recoveryTabs(host));
