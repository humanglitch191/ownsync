import * as Y from "yjs";
import { concat, hex, tableFileId, unhex } from "../../../protocol/ownsync";
import type { Entry, Local, NoteEntry, NoteMeta, NoteStructure, Ref, Row } from "./legacyTypes";
import { places, type IndexValue } from "./legacyPlaces";

interface Source {
    get<T>(key: string): Promise<T | undefined>;
    list<T>(prefix: string): Promise<[string, T][]>;
}
const suffix = (p: string, s: string) => p.replace(/(\.[^./]*)?$/, (_, ext) => ` (conflict ${s})${ext ?? ""}`);

function migratedId(key: Uint8Array, id: string) {
	if (!/^(?:[0-9a-f]{2})+$/.test(id)) throw new Error("Invalid legacy attachment identity");
	return tableFileId(key, unhex(id)).then(hex);
}

export type GenesisRow = Row & { dateAtCommit?: true };

export function checkLocalPaths(locals: Iterable<Local>) {
	const paths = new Set<string>();
	for (const { path } of locals) {
	if (paths.has(path)) throw new Error("Multiple local attachment IDs at " + path);
	paths.add(path);
}
}
export async function conflictSuffix(vaultNameKey: Uint8Array, hash: string, counter: number): Promise<string> {
if (!/^[0-9a-f]{64}$/i.test(hash) || !Number.isInteger(counter) || counter < 0 || counter > 0xffffffff) throw new Error("Invalid suffix input");
const retry = new Uint8Array(counter ? 4 : 0);
if (counter) new DataView(retry.buffer).setUint32(0, counter);
const key = await crypto.subtle.importKey("raw", vaultNameKey, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
const input = concat(new TextEncoder().encode("ownsync/conflict-suffix\0"), unhex(hash), retry);
return hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, input))).slice(0, 6);
}

async function* attachmentRows(store: Source, notes: Map<string, IndexValue>, key: Uint8Array): AsyncGenerator<GenesisRow> {
    const docs = new Map<string, Ref[]>();
    for (const [id, value] of notes) if (!value.p.endsWith(".md")) {
        const body = await store.get<Uint8Array>("state:" + id);
        if (!body) continue;
        const doc = new Y.Doc();
        try {
            Y.applyUpdate(doc, body);
            docs.set(id, doc.getArray<Ref>("v").toArray());
        } finally { doc.destroy(); }
    }
	const paths = places(notes), occupied = new Set(paths.values());
	const emitted = new Set<string>();
	let seq = 0;
	for (const id of [...notes.keys()].sort()) {
		const v = notes.get(id)!;
		if (v.p.endsWith(".md")) continue;
		const versions = docs.get(id) ?? [];
		const seen = new Set<string>();
		for (const ref of versions) {
			if (typeof ref.u !== "string" || !ref.u)
				throw new Error("Missing or invalid legacy version identity at " + v.p);
			if (seen.has(ref.h)) continue;
			const first = !seen.size;
			seen.add(ref.h);
			let source = first ? id : ref.u;
			let replaced = false;
			// A split might already have published the child and still list it in the parent.
			if (!first && notes.has(source)) {
				if (docs.get(source)?.some(r => r.h === ref.h)) continue;
				replaced = true;
				source += ref.u; // the advanced child keeps its ordinary ID
			}
			if (emitted.has(source)) throw new Error("Invalid legacy attachment identity");
			emitted.add(source);
			const original = paths.get(id) ?? v.p;
			let path = original;
			if (!first) {
				let n = 0;
				do { path = suffix(original, await conflictSuffix(key, ref.h, n++)); } while (occupied.has(path));
				occupied.add(path);
			}

			yield {
				file: await migratedId(key, source), seq: ++seq, path, bytes: ref, mtime: null,
				deleted: v.d === undefined ? null : v.t ?? null,
				...(replaced || (v.d !== undefined && v.t === undefined) ? { dateAtCommit: true } as const : {})
			};
		}
	}
}

type StoredEntry = Entry & { renameSources?: [string, string][] };

// A local Y.Map.set writes a new item for that key. Look it up in the persisted document:
// the wire update for a replacement may inherit its key from the previous item.
// Older 0.2.x outboxes only have the replacement item; its collected predecessor has no path.
function unsentPaths(index: Y.Doc, out: StoredEntry[]) {
	const notes = index.getMap<IndexValue>("notes"), paths = new Map<string, string | undefined>(), current = new Set<string>();
	for (const e of out) if (e.doc === "index") {
		const from = new Map(e.renameSources);
		for (const struct of Y.decodeUpdate(e.data).structs) {
			if (!(struct instanceof Y.Item)) continue;
			if (struct.id.clock >= Y.getState(index.store, struct.id.client)) continue;
			const item = Y.getItem(index.store, struct.id);
			if (item instanceof Y.Item && item.parent === notes && item.parentSub !== null) {
				const key = item.parentSub;
				if (!paths.has(key)) paths.set(key, from.get(key));
				if (!item.deleted) current.add(key);
			}
		}
	}
	for (const key of paths.keys()) if (!current.has(key)) paths.delete(key);
	return paths;
}

// forget() cleared diskPath/baseHash before recording an offline deletion. The deletion vector
// proves which attachment document the user had seen. A later version is never evidence for del.
async function deletedBase(store: Source, id: string, seen: string) {
	const data = await store.get<Uint8Array>("state:" + id);
	if (!data) return;
	const doc = new Y.Doc();
	try {
		Y.applyUpdate(doc, data);
		const covered = Y.decodeStateVector(Uint8Array.from(atob(seen), c => c.charCodeAt(0)));
		for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(doc)))
			if (clock > (covered.get(client) ?? 0)) return;
		return doc.getArray<Ref>("v").get(0);
	} finally { doc.destroy(); }
}

// Capture these bases together with the handoff marker, before starting either disk planner.
export async function legacyBases(store: Source, key: Uint8Array) {
	const locals = new Map<string, Local>();
	const puts = new Map<string, unknown>();
	const queued = (await store.list<StoredEntry>("out:")).sort(([a], [b]) => Number(a.slice(4)) - Number(b.slice(4)));
	const out = queued.map(([,e]) => e);
	const pending = new Set(out.map(e => e.doc));
	const restores = new Set(out.filter(e => e.kind === "snapshot").map(e => e.doc));
	const index = new Y.Doc();
	try {
		const data = await store.get<Uint8Array>("index");
		if (data) Y.applyUpdate(index, data);
		const notes = new Map(index.getMap<IndexValue>("notes").entries()), changed = unsentPaths(index, out);
		const paths = places(notes);
		// A tombstone or a never-downloaded file can survive solely as a local
		// version reference. Keep those references until table catch-up proves
		// which IDs made it into genesis, including legacy split versions.
		for await (const r of attachmentRows(store, notes, key))
			puts.set("table/legacy/" + r.file, { path: r.path, bytes: r.bytes, removed: r.dateAtCommit || r.deleted !== null });
		for (const id of notes.keys()) {
			const entry = notes.get(id)!;
			if (!entry.p.endsWith(".md")) continue;
			const m = await store.get<NoteMeta>("note:" + id);
			const base = await store.get<Uint8Array>("base:" + id);
			// A backup may hold the missing prefix only in its last agreement.
			// Keep the union in the same handoff commit as the planner seed.
			if (base) {
				const current = await store.get<Uint8Array>("state:" + id);
				const merged = current ? Y.mergeUpdates([current,base]) : base;
				if (!current || merged.length !== current.length || merged.some((b,i) => b !== current[i]))
					puts.set("state:" + id, merged);
			}
			const basePath = changed.has(id) ? changed.get(id) : m?.diskPath;
			const change: NoteStructure | undefined = !changed.has(id) ? undefined : entry.d === undefined
				? { t: "set", path: paths.get(id) ?? entry.p, basePath, ...(restores.has(id) ? { legacyRestore: true } as const : {}) }
				: { t: "del", path: entry.p, vector: entry.d };
			const seed: NoteEntry = { id, file: await migratedId(key, id), diskPath: m?.diskPath, basePath,
				editor: m?.open ? "owed-recover" : m?.owed === "doc" ? "owed-doc" : m?.owed === "recover" ? "owed-recover" : "closed",
				baseState: m?.baseHash === undefined ? undefined : base ?? await store.get<Uint8Array>("state:" + id),
				intended: m?.writing ? base : undefined, copyOf: m?.copyOf,
				legacy: entry.d === undefined ? { t: "set", path: paths.get(id) ?? entry.p } : { t: "del", path: entry.p, vector: entry.d },
				firstTextPending: pending.has(id), change };
			puts.set("table/note-state/" + id, seed);
		}
		for (const [k, m] of await store.list<NoteMeta>("note:")) {
			const id = k.slice(5), entry = notes.get(id);
			const removed = !m.diskPath && changed.has(id) && entry?.d !== undefined;
			const path = m.diskPath ?? (removed ? entry?.p : undefined);
			if (!path || path.endsWith(".md")) continue;
			const file = await migratedId(key, id);
			let bytes: Local["base"]["bytes"];
			if (!pending.has(id)) {
				if (removed) bytes = await deletedBase(store, id, entry!.d!);
				else {
					const upload = await store.get<{ base?: string }>("up:" + id);
					const h = upload ? upload.base : m.baseHash;
					if (h) bytes = { h }; // never substitute a staged hash for its agreement
				}
			}
			locals.set("table/local/" + file, { path, base: { path: changed.has(id) ? changed.get(id) : path, bytes }, removed });
		}
	} finally { index.destroy(); }
	checkLocalPaths(locals.values());
	for (const [k, v] of locals) puts.set(k, v);
	puts.set("table/migrated", true);
	return puts;
}
