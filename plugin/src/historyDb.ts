import { MAX_BYTES, keepCopies, type Copy } from "./historyRules";

const META = "meta", TEXT = "text", STATE = "state";

/** `gone`: a copy of a note since deleted, kept only for its deleted copy's sake; another note at its path doesn't list it. */
export interface Entry extends Copy { id: string; mtime: number; gone?: boolean }
export interface Sample { noteId?: string; path: string; text: string; mtime: number }
function request<T>(req: IDBRequest<T>): Promise<T> {
	return new Promise((resolve, reject) => {
		req.onsuccess = () => resolve(req.result);
		req.onerror = () => reject(req.error);
	});
}

interface HistoryEdit {
	entries: Map<string, Entry>;
	read(id: string): Promise<string | undefined>;
	add(sample: Sample, time: number, deleted?: boolean): boolean;
}

export class HistoryDb {
	private readonly db: Promise<IDBDatabase>;
	private retention?: { revision: string; entries: Map<string, Entry> };

	constructor(name: string, onError: (err: unknown) => void) {
		const open = indexedDB.open(name, 2);
		open.onupgradeneeded = event => {
			const db = open.result;
			if (!event.oldVersion) {
				db.createObjectStore(META, { keyPath: "id" });
				db.createObjectStore(TEXT);
			}
			open.transaction!.objectStore(META).createIndex("path", "path");
			db.createObjectStore(STATE);
		};
		this.db = request(open);
		void this.db.catch(onError);
	}

	async entries(): Promise<Entry[]> {
		return request((await this.db).transaction(META).objectStore(META).getAll());
	}

	async text(id: string): Promise<string | undefined> {
		return request((await this.db).transaction(TEXT).objectStore(TEXT).get(id));
	}

	/** Read the metadata and commit edits, text, and eviction together, including across windows. */
	async edit<T>(update: (edit: HistoryEdit) => T | Promise<T>, paths?: string[]): Promise<T> {
		const tx = (await this.db).transaction([META, TEXT, STATE], "readwrite");
		const meta = tx.objectStore(META), texts = tx.objectStore(TEXT);
		const done = new Promise<void>((resolve, reject) => {
			tx.oncomplete = () => resolve();
			tx.onabort = () => reject(tx.error ?? new Error("History write stopped."));
		});
		try {
			const state = tx.objectStore(STATE);
			const rows: Entry[] = paths
				? (await Promise.all([...new Set(paths)].map(path => request(meta.index("path").getAll(path))))).flat()
				: await request(meta.getAll());
			const original = new Map(rows.map(e => [e.id, e]));
			const entries = new Map(original);
			const additions = new Map<string, string>();
			const originalSize = entries.size;
			const result = await update({
				entries,
				read: (id) => request(texts.get(id)),
				add: ({ path, text, mtime, noteId }, time, deleted) => {
					// Budget UTF-16 text and path plus the metadata for each entry, including empty notes.
					const size = 2 * (text.length + path.length) + 128;
					if (size > MAX_BYTES) return false;
					const id = crypto.randomUUID();
					entries.set(id, { id, path, time, mtime, size, deleted, noteId });
					additions.set(id, text);
					return true;
				},
			});
			const removed = new Set([...original.keys()].filter(id => !entries.has(id)));
			const changed = [...entries.values()].filter(e => e !== original.get(e.id));
			if (!changed.length && !removed.size) {
				await done;
				return result;
			}

			const revision = await request(state.get("revision"));
			let all = this.retention && this.retention.revision === revision ? this.retention.entries : undefined;
			if (additions.size || entries.size !== originalSize) {
				// Only metadata is cached. Another window's transaction invalidates it.
				if (!all) {
					const every: Entry[] = paths ? await request(meta.getAll()) : rows;
					all = new Map(every.map(e => [e.id, e]));
				}
				const candidates = new Map(all);
				for (const id of removed) candidates.delete(id);
				for (const e of changed) candidates.set(e.id, e);
				const kept = new Set(keepCopies([...candidates.values()], Date.now()).map(e => e.id));
				for (const id of candidates.keys()) if (!kept.has(id)) removed.add(id);
			}
			for (const e of changed) {
				if (removed.has(e.id)) continue;
				meta.put(e);
				if (additions.has(e.id)) texts.put(additions.get(e.id), e.id);
			}
			for (const id of removed) {
				meta.delete(id);
				texts.delete(id);
			}
			const next = crypto.randomUUID();
			state.put(next, "revision");
			await done;
			if (all) {
				for (const id of removed) all.delete(id);
				for (const e of changed) if (!removed.has(e.id)) all.set(e.id, e);
				this.retention = { revision: next, entries: all };
			}
			return result;
		} catch (err) {
			try { tx.abort(); } catch { /* Already finished. */ }
			await done.catch(() => {});
			throw err;
		}
	}

	async close(): Promise<void> {
		(await this.db).close();
	}
}
