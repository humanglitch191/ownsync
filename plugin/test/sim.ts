// The plugin uses window's timers (they work in Obsidian's pop-out windows); in Node, the global ones are those.
(globalThis as { window?: unknown }).window ??= globalThis;
import type { KeyPorts, KeyState } from "../src/keys";

/** A device's keys kept in memory, where the plugin uses IndexedDB and Obsidian's secret storage. */
export function memoryPorts(ring: string | null = null): KeyPorts {
	let state: KeyState | undefined;
	return {
		load: async () => state,
		save: async (s) => { state = s; },
		loadRing: () => ring,
		saveRing: (r) => { ring = r; },
	};
}
