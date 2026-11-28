export interface NoteRecord {
	kind: "note";
	path: string;
	id: string; // stable Yjs document ID, including across key rotations
	snapshot?: string; // base64 Yjs snapshot at deletion
	vector?: string; // legacy tombstones only
}

export interface NoteRow extends NoteRecord {
	epoch?: number; // local provenance, absent in 0.2.6
	file: string;
	seq: number;
	deleted: number | null;
}
