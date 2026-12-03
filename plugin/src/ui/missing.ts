import type { List, Result } from "./flow";

/** Notes whose file is gone from this device. Nothing is deleted anywhere until the person says so. */
export interface Missing { item: string; rev: number; path: string; changed: string }
export interface MissingHost {
	missing(): readonly Missing[];
	bringBack(items: readonly Missing[]): Promise<Result>;
	deleteEverywhere(items: readonly Missing[]): Promise<Result>;
}
const many = (items: readonly Missing[]) => items.length === 1 ? items[0]!.path : `${items.length} notes`;
export const missingList = (host: MissingHost): List<Missing> => {
	const back = { run: (m: readonly Missing[]) => host.bringBack(m), done: "Brought back.", kind: "primary" as const };
	const remove = {
		ask: (m: readonly Missing[]) => `Delete ${many(m)} on every device? Deleted notes stay in Recently deleted for 30 days.`,
		run: (m: readonly Missing[]) => host.deleteEverywhere(m), done: "Deleted everywhere.", kind: "danger" as const,
	};
	return {
		title: "Gone from this device",
		empty: "No notes are missing.",
		load: async () => host.missing(),
		key: m => JSON.stringify([m.item, m.rev, m.path, m.changed]),
		name: m => m.path.split("/").pop()!,
		detail: m => m.path + " · " + m.changed,
		each: [{ ...back, label: () => "Bring back" }, { ...remove, label: () => "Delete everywhere" }],
		all: [{ ...back, label: m => `Bring back all ${m.length}` }, { ...remove, label: m => `Delete all ${m.length} everywhere` }],
	};
};

/** Deliveries that could not be applied after three honest connection cycles. Kept sealed, for review only. */
export interface Kept { item: string; seq: number; name: string }
export interface KeptHost {
	kept(): Promise<readonly Kept[]>;
	text(delivery: Kept): Promise<string | undefined>;
	copy(delivery: Kept): Promise<string | undefined>;
	drop(delivery: Kept): Promise<Result>;
}
const keptShown = (host: KeptHost, kept: Kept): List<Kept> => ({
	title: "Kept delivery",
	empty: "This delivery is no longer kept on this device.",
	load: async () => (await host.kept()).filter(row => row.item === kept.item && row.seq === kept.seq),
	key: row => JSON.stringify([row.item, row.seq]),
	name: row => row.name,
	detail: () => "This delivery could not be applied. Showing it does not apply it.",
	preview: async row => host.text(row),
	each: [{
		label: () => "Copy",
		run: async ([row]) => {
			const text = await host.copy(row!);
			if (text === undefined) return "failed";
			await navigator.clipboard.writeText(text);
			return "done";
		},
		done: "Copied.",
	}],
	back: () => keptList(host),
});
export const keptList = (host: KeptHost): List<Kept> => ({
	title: "Kept for review",
	empty: "No undeliverable content is kept on this device.",
	load: async () => host.kept(),
	key: row => JSON.stringify([row.item, row.seq]),
	name: row => row.name,
	detail: row => `Could not be applied · kept copy ${row.seq}`,
	open: { label: "Show", list: row => keptShown(host, row) },
	each: [{
		label: () => "Drop record",
		ask: ([row]) => `Drop the kept copy of ${row!.name}? The content will no longer be recoverable here.`,
		run: async ([row]) => host.drop(row!),
		done: "Kept copy dropped.", kind: "danger" as const,
	}],
});
