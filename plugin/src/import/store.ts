// The old IdbStore constructor initializes a missing database. Migration must never do that.
import type { Entry, Meta, NoteMeta, Ref } from './legacyTypes';
import type { NoteEntry, NoteIntent } from './legacyTypes';
import type { Intent, Local, Observation, Pending, Row } from './legacyTypes';
import type { Copy } from './legacyTypes';
import { legacyBases } from './legacyBases';
import { readIndex } from './yState';

async function existing(factory: IDBFactory, name: string, stores: string[], versions = [1]) {
    return new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open(name);
        request.onupgradeneeded = () => request.transaction!.abort();
        request.onerror = () => reject(request.error??Error('Could not read the 0.2.6 database.'));
        request.onsuccess = () => {
            const db = request.result;
            if (!versions.includes(db.version) || stores.some(s => !db.objectStoreNames.contains(s))) {
                db.close(); reject(Error('Unsupported 0.2.6 database schema')); return;
            }
            db.onversionchange = () => db.close();
            resolve(db);
        };
    });
}
function result<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error??Error('Could not read the 0.2.6 database.'));
    });
}
function get<T>(s: IDBObjectStore, key: string): Promise<T | undefined> { return result(s.get(key)) }
export interface Queued extends Entry { key: string }
async function queue(s: IDBObjectStore, doc?: string): Promise<Queued[]> {
    const rows: Queued[] = [];
    await new Promise<void>((resolve, reject) => {
        const request = s.openCursor(IDBKeyRange.bound('out:', 'out:\uffff'));
        request.onerror = () => reject(request.error??Error('Could not read the 0.2.6 database.'));
        request.onsuccess = () => {
            const cursor = request.result;
            if (!cursor) { resolve(); return }
            const key = String(cursor.key), entry: unknown = cursor.value;
            if (!/^out:\d+$/.test(key) || !entry || typeof entry !== 'object' ||
                !('doc' in entry) || typeof entry.doc !== 'string' ||
                !('kind' in entry) || entry.kind !== 'snapshot' && entry.kind !== 'update' ||
                !('data' in entry) || !(entry.data instanceof Uint8Array)) {
                reject(Error('Unreadable 0.2.6 outbox entry ' + key)); return;
            }
            if (doc === undefined || doc === entry.doc) rows.push({ ...entry, doc: entry.doc, kind: entry.kind, data: entry.data, key });
            cursor.continue();
        };
    });
    return rows.sort((a, b) => Number(a.key.slice(4)) - Number(b.key.slice(4)));
}
export interface NoteSource {
    id: string; entry?: NoteEntry; body?: Uint8Array; oldBase?: Uint8Array; oldMeta?: NoteMeta;
    intendedWrite?: NoteIntent; queue: Queued[];
}
export interface AttachmentSource {
    file: string; row?: Row; local?: Local; pending?: Pending; legacy?: { path: string; bytes: Ref; removed: boolean };
    intent?: Intent; observed?: Observation;
}
export async function openDevice(factory: IDBFactory, vaultId: string) {
    const db = await existing(factory, 'ownsync:' + vaultId, ['kv']);
    const store = () => db.transaction('kv', 'readonly').objectStore('kv');
    return {
        async *records() {
            const keys = await result(store().getAllKeys());
            for (const key of keys) {
                if (typeof key !== 'string') throw Error('Unreadable legacy store key');
                if (!/^(table\/|index$|meta$|out:|state:|base:|note:|up:)/.test(key)) continue;
                if (key.startsWith('table/blob/') || key.startsWith('table/stage/')) continue;
                const value = await get<unknown>(store(), key);
                if (value === undefined) throw Error('Missing legacy record ' + key);
                yield [key, value] as const;
            }
        },
        close: () => db.close(),
        // For a device stopped before table handoff. Reuse the original pure projection,
        // including index outbox rename sources and collision names. Never install its rows.
        async preTable(nameKey: Uint8Array) {
            return legacyBases({
                get: <T>(key: string) => get<T>(store(), key),
                async list<T>(prefix: string): Promise<[string, T][]> {
                    const s = store(), range = IDBKeyRange.bound(prefix, prefix + '\uffff');
                    const [keys, values] = await Promise.all([result(s.getAllKeys(range)), result(s.getAll(range))]);
                    return keys.map((key, i) => [String(key), values[i] as T]);
                },
            }, nameKey);
        },
        // Old upload journal and state may be the only source of a private attachment.
        async legacyUpload(id: string) {
            const s = store();
            const [upload, state, meta] = await Promise.all([get<unknown>(s, 'up:' + id), get<Uint8Array>(s, 'state:' + id), get<NoteMeta>(s, 'note:' + id)]);
            return { upload, state, meta };
        },
        async catalog() {
            const s = store();
            const [keys, body, outbox, stream, table, noteMeta, migrated] = await Promise.all([
                result(s.getAllKeys()), get<Uint8Array>(s, 'index'), queue(s), get<Meta>(s, 'meta'),
                get<{ cursor: number; intent?: Intent }>(s, 'table/meta'), get<{ intent?: NoteIntent; noteAuthority: boolean }>(s, 'table/note-meta'), get<true>(s, 'table/migrated')
            ]);
            const index = readIndex(body, outbox.filter(e => e.doc === 'index').map(e => e.data));
            const noteIds = new Set<string>(), attachmentIds = new Set<string>(), unclassified = new Set<string>();
            for (const [id, v] of index.names) (v.p.endsWith('.md') ? noteIds : unclassified).add(id);
            for (const key of keys.map(String)) {
                if (key.startsWith('table/note-state/')) noteIds.add(key.slice(17));
                for (const prefix of ['table/latest/', 'table/local/', 'table/pending/', 'table/legacy/', 'table/parked/'])
                    if (key.startsWith(prefix)) attachmentIds.add(key.slice(prefix.length));
                for (const prefix of ['note:', 'base:', 'state:', 'up:']) if (key.startsWith(prefix)) unclassified.add(key.slice(prefix.length));
            }
            for (const e of outbox) if (e.doc !== 'index') unclassified.add(e.doc);
            for (const id of noteIds) unclassified.delete(id);
            return {
                migrated, noteIds: [...noteIds], attachmentIds: [...attachmentIds], unclassified: [...unclassified], index, indexState: body, outbox, stream, table, noteMeta,
                staged: keys.map(String).filter(k => k.startsWith('table/blob/') || k.startsWith('table/stage/'))
            };
        },
        // Cut coverage needs no outbox scan. Walking a vault must not reread
        // every private update for each entry in the cutover list.
        async confirmedNote(id: string) {
            const s = store();
            const [entry, body] = await Promise.all([get<NoteEntry>(s, 'table/note-state/' + id), get<Uint8Array>(s, 'state:' + id)]);
            return { row: entry?.row, body };
        },
        async note(id: string, projection?: ReadonlyMap<string, unknown>, outbox?: Queued[]): Promise<NoteSource> {
            const s = store();
            const [current, body, oldBase, oldMeta, meta, queued] = await Promise.all([
                get<NoteEntry>(s, 'table/note-state/' + id), get<Uint8Array>(s, 'state:' + id), get<Uint8Array>(s, 'base:' + id),
                get<NoteMeta>(s, 'note:' + id), get<{ intent?: NoteIntent }>(s, 'table/note-meta'), outbox ?? queue(s, id)
            ]);
            const entry = current ?? projection?.get('table/note-state/' + id) as NoteEntry | undefined;
            if (entry && (entry.id !== id || entry.row && (entry.row.id !== id || entry.row.file !== entry.file))) {
                const path = entry?.row?.path ?? entry?.diskPath;
                throw Error((typeof path === 'string' && path ? path + ': ' : '') + 'Inconsistent legacy note identity');
            }
            return { id, entry, body, oldBase, oldMeta, intendedWrite: meta?.intent?.id === id ? meta.intent : undefined, queue: queued };
        },
        async attachment(file: string, projection?: ReadonlyMap<string, unknown>): Promise<AttachmentSource> {
            const s = store();
            const [row, storedLocal, pending, storedLegacy, meta] = await Promise.all([
                get<Row>(s, 'table/latest/' + file), get<Local>(s, 'table/local/' + file), get<Pending>(s, 'table/pending/' + file),
                get<AttachmentSource['legacy']>(s, 'table/legacy/' + file), get<{ intent?: Intent }>(s, 'table/meta')
            ]);
            const local = storedLocal ?? projection?.get('table/local/' + file) as Local | undefined;
            const legacy = storedLegacy ?? projection?.get('table/legacy/' + file) as AttachmentSource['legacy'];
            if (row && row.file !== file) throw Error('Inconsistent attachment identity');
            const path = local?.path ?? row?.path ?? legacy?.path;
            const observed = path ? await get<Observation>(s, 'table/observed/' + path) : undefined;
            return { file, row, local, pending, legacy, intent: meta?.intent?.file === file ? meta.intent : undefined, observed };
        },
        stagedBytes: (version: string) => get<Uint8Array>(store(), 'table/blob/' + version),
        stageMarker: (version: string) => get<unknown>(store(), 'table/stage/' + version),
        parked: (file: string) => get<Ref & { path?: string }>(store(), 'table/parked/' + file),
    };
}

export async function openHistory(factory: IDBFactory, historyId: string) {
    const db = await existing(factory, 'ownsync-history-' + historyId, ['meta', 'text'], [1, 2]);
    return {
        close: () => db.close(), async records() {
            const tx = db.transaction(['meta', 'text'], 'readonly');
            const entriesRequest: IDBRequest<unknown[]> = tx.objectStore('meta').getAll();
            const [entries, bodyIds] = await Promise.all([result(entriesRequest), result(tx.objectStore('text').getAllKeys())]);
            const ids = new Set(bodyIds);
            const valid = (e: unknown): e is {id: string} & Copy =>
                !!e && typeof e === 'object' &&
                'id' in e && typeof e.id === 'string' && ids.delete(e.id) &&
                'path' in e && typeof e.path === 'string' &&
                'time' in e && Number.isSafeInteger(e.time) && 'size' in e && Number.isSafeInteger(e.size) &&
                (!('noteId' in e) || e.noteId === undefined || typeof e.noteId === 'string') &&
                (!('deleted' in e) || e.deleted === undefined || typeof e.deleted === 'boolean');
            if (entries.length !== ids.size || !entries.every(valid)) throw Error('Incomplete legacy History');
            return entries;
        }, async text(id: string) {
            const v = await get<string>(db.transaction('text', 'readonly').objectStore('text'), id);
            if (typeof v !== 'string') throw Error('Missing legacy History body');
            return v;
        }
    };
}
