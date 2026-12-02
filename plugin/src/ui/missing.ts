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
