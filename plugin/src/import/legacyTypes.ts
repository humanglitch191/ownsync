/** "index" (the vault's note map and snapshot ledger) or a note's or attachment's ID. */
type DocId = string;

/** An encrypted vault snapshot recorded in the synced index. */
export interface SnapshotLedgerEntry {
	/** The Worker's UTC day number (days since the epoch). */
	day: number;
	epoch: number;
	/** SHA-256 hashes of the sealed part envelopes, in order. */
	parts: string[];
	notesOnly: boolean;
	/** Milliseconds since the epoch on the device that took the snapshot. */
	takenAt: number;
}

/** A Yjs update for one document. A snapshot is the whole document; the server may drop what it replaces. */
export interface Entry {
	doc: DocId;
	kind: "update" | "snapshot";
	data: Uint8Array;
}

export interface DiskFile {
	path: string;
	mtime: number;
	size: number;
}

/** One version of an attachment's content. An attachment's document holds these (array "v"), not text. */
export interface Ref {
	/** `chunkName` of the whole content. */
	h: string;
	/** Size in bytes. */
	n: number;
	/** The chunks' names, in order. */
	c: string[];
	/** Unique to this version: the ID it becomes an attachment of its own under, if it loses a conflict. */
	u: string;
	/** 1: its chunks are this version's alone, named with `u` and their place (DESIGN.md section 10). */
	s?: 1;
}

/** Placement and agreement fields read from a legacy note:<id> during migration. */
export interface NoteMeta {
	/** Where the note is on this device's disk, if it is. */
	diskPath?: string;
	/** Hash of the text (of an attachment: its `h`) that disk and document last agreed on. */
	baseHash?: string;
	/** The note is open in an editor. Still set at startup means the app stopped while it was open. */
	open?: boolean;
	/** This note is a "(recovered …)" copy of that note's unsaved editor text. */
	copyOf?: string;
	/** The engine is about to write, or has just written, this note's file, and hasn't recorded the result. */
	writing?: boolean;
	/** The file is an editor's save that the document must overwrite (after a close, or after a crash). */
	owed?: "doc" | "recover";
}

export interface Meta {
	/** Every entry up to this seq has been applied. */
	cursor: number;
	/** False until the first catch-up finishes: until then, local files are not yet compared with the vault. */
	synced: boolean;
	nextOut: number;
}
interface RecordData { path: string; bytes: Ref; mtime: number | null }
export interface Row extends RecordData { epoch?: number; file: string; seq: number; deleted: number | null }

export function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isLegacyRef(value: unknown): value is Ref {
	return isRecord(value) && typeof value.h === "string" && typeof value.n === "number" &&
		Array.isArray(value.c) && value.c.every(chunk => typeof chunk === "string") &&
		typeof value.u === "string" && (value.s === undefined || value.s === 1);
}
export interface Local {
	path: string;
	base: { path?: string; bytes?: Pick<Ref, "h"> & Partial<Ref> };
	removed?: boolean; // explicit delete or authoritative startup absence, retained across an in-flight proposal
	redundant?: { target: string; hash: string };
}
export interface Observation { path: string; size: number; mtime: number; hash?: string }
export type Request = { req: string; file: string } & (
	| { t: "del"; base: number; data: RecordData }
	| { t: "set"; base: number | null; data: RecordData }
	| { t: "restore"; base: number; data: RecordData }
);
export interface Pending {
	request: Request;
	packet: Uint8Array;
	sourcePath?: string;
	agreePath?: boolean;
	agreeBytes?: boolean;
	repair?: boolean;
	acceptedDelete?: number;
	sealedDeletion?: true; // absent on 0.2.6 packets
	priorEpoch?: number | null; // a replay may acknowledge an earlier packet; null for 0.2.6
	retireLegacy?: boolean; // tombstone recreated via set, then del with exactly the accepted seq
}
export type Intent = { file: string; path: string; seq: number; authority?: string } & (
	| { kind: "write"; before: string | null; data: RecordData }
	| { kind: "rename"; from: string; hash: string }
	| { kind: "park"; hash: string; saved: Ref }
	| { kind: "remove"; hash: string }
);
interface NoteRecord {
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
export type NoteStructure =
	| { t: "set"; path: string; basePath?: string; legacyRestore?: true }
	| ({ t: "del"; path: string; legacyRenameBase?: number } & ({ snapshot: string; vector?: never } | { vector: string; snapshot?: never }))
	| { t: "restore"; path: string; base: number };

interface NoteRequest {
	req: string;
	file: string;
	base: number | null;
	action: NoteStructure["t"];
	path: string;
	change: NoteStructure;
	accepted?: number;
}

type EditorMode = "closed" | "open" | "owed-doc" | "owed-recover";

export interface NoteEntry {
	id: string;
	file: string;
	row?: NoteRow;
	diskPath?: string;
	basePath?: string;
	baseState?: Uint8Array;
	baseStat?: { mtime: number; size: number; hash: string };
	intended?: Uint8Array;
	intendedHash?: string;
	editor: EditorMode;
	missing?: { path: string; snapshot: string };
	// Note: The one-copy cap is per device, because copyOf and conflictOriginPath are local state.
	copyOf?: string;
	conflictOriginPath?: string;
	/** Hash of disk text already preserved in a newly created conflict copy while awaiting rewrite. */
	forkedHash?: string;
	held?: boolean;
	/** Latest readable outside save while the conflict-copy limit prevents publication. */
	heldText?: string;
	change?: NoteStructure;
	legacy?: NoteStructure; // fallback for a legacy row omitted from genesis
	inFlight?: NoteRequest;
	join?: { path: string; hash: string };
	firstTextPending?: boolean;
	needsInitialPublish?: boolean;
	needsSnapshotPublish?: boolean;
	/** Durable unqueued/unacked merge payload so crash between NoteDevice commit and outbox commit never loses a publish. */
	unpublished?: { update: Uint8Array; isSnapshot?: boolean };
}

export type NoteIntent =
	| { kind: "write"; id: string; path: string; text: string; expectedHash: string | null; seq: number }
	| { kind: "move"; id: string; from: string; path: string; expectedHash: string; seq: number; park?: true }
	| { kind: "remove"; id: string; path: string; expectedHash: string; seq: number };


export interface Copy {
	noteId?: string;
	path: string;
	time: number;
	size: number;
	deleted?: boolean;
}
