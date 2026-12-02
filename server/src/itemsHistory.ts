import { snapshotsToPrune } from "./snapshots";

export const DAY = 86_400_000;
export const WINDOW = 600_000;
export const HISTORY_BYTES = 25_000_000;
export const HISTORY_COUNT = 50;
export const FILE_BYTES = 100_000_000;
export const DELETED_DAYS = 30;
export const CHUNK_GRACE = 2 * DAY;

export type Pointer = { item: string; rev: number };
export type Snapshot = { part?: number; count?: number; id: string; epoch: number; at: number; refs: Pointer[]; names: Uint8Array; chunks: string[] };

export function expiredSnapshots(rows: { id: string; at: number }[], now: number) {
	// The deployed daily/weekly schedule also protects the two newest complete
	// snapshots. Size zero deliberately switches off its old copied-bytes budget.
	return snapshotsToPrune(rows.map(row => ({ ...row, day: Math.floor(row.at / DAY), size: 0, complete: true })), Math.floor(now / DAY));
}
