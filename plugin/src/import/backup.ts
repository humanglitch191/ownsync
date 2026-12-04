import {validVaultPath} from '../engine/client/seal';
import { hex, nameKey } from '../../../protocol/ownsync';
import { visiblePath } from '../core/table/path';
import { verifyAttachment, type NamingKey } from './attachment';
import { readFile, type Files } from './file';
import { places } from './legacyPlaces';
import type { DiskFile, Ref, SnapshotLedgerEntry } from './legacyTypes';
import { noteHash } from './noteHash';
import { openSnapshot } from './snapshotReader';
import { openDevice, openHistory } from './store';
import { writeBackup, type BackupDestination, type BackupFile } from './writer';
import { attachmentVersions, combinedState, noteText } from './yState';

type AttachmentRef = Omit<Ref, 'u'> & { u?: string };
export interface LegacyPrivateSource {
    factory: IDBFactory;
    vaultId: string;
    historyId: string | undefined; // Read the released ownsync-history-id slot without creating it.
    naming: NamingKey;
    files: Files & { list(): Promise<DiskFile[]> };
    editors(): Iterable<{ view: string; path: string; text: string }>;
    // Includes the old plugin's attachment and note scratch trees, even when
    // a journal was interrupted. Paths are relative to that scratch root.
    snapshotJsonLimit?: number;
    leftInPlace?(path: string): void;
    privateFiles(): AsyncIterable<{ path: string; bytes: Uint8Array } | { left: DiskFile }>;
}

export interface LegacyBackupSource extends LegacyPrivateSource {
    keyFor(epoch: number): Uint8Array | undefined;
    phone?: boolean;
    snapshotParts(id: string, entry: SnapshotLedgerEntry): Promise<Uint8Array[]>;
    /** Undefined means a definite missing chunk. Read failures reject. */
    attachment(ref: AttachmentRef): Promise<Uint8Array | undefined>;
    // Enumerate applicable backed-up versions even if the current preference
    // is off. An unavailable read must reject, rather than yield an empty list.
    backedHistory(noteIds: readonly string[]): AsyncIterable<{ id: string; noteId: string; text: string; takenAt: number }>;
}

const encoder = new TextEncoder();
const text = (value: string) => encoder.encode(value);
const json = (value: unknown) => text(JSON.stringify(value, (_key, v: unknown) => v instanceof Uint8Array ? { $bytes: hex(v) } : v));
const name = noteHash; // Keep arbitrary legacy keys out of filenames; the originals are in the metadata.
const natural = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
function check(ok: unknown, detail: string): asserts ok {
    if (!ok) throw Error('Unreadable 0.2.6 ' + detail);
}

// Compare the live lines with the last completed save before materializing the editor.
export function backupEditor(view: string, path: string, editor: Pick<import('obsidian').Editor, 'getLine' | 'lineCount' | 'getValue'>,
    diskSize: number, limit: number, saved?: string) {
    let size = 0, offset = 0, extraCR = 0, matches = saved !== undefined;
    for (let i = 0, count = editor.lineCount(); i < count; i++) {
        if (i && matches && saved!.startsWith('\r\n', offset)) { offset++; extraCR++; }
        if (i) { size++; matches = matches && saved![offset] === '\n'; offset++; }
        const line = editor.getLine(i);
        matches = matches && saved!.startsWith(line, offset);
        offset += line.length;
        for (const ch of line) size += ch.length === 2 ? 4 : ch < '\u0080' ? 1 : ch < '\u0800' ? 2 : 3;
    }
    if (size <= limit && diskSize <= limit) return [{view, path, text:editor.getValue()}];
    if (!validVaultPath(path)) return [];
    if (matches && offset === saved?.length && size + extraCR === diskSize) return [];
    throw Error(path + ' is open with unsaved changes and is too large to move on this device. Close it, or move this vault on a computer first.');
}
async function* capture(source: LegacyPrivateSource, full?: LegacyBackupSource, left = new Map<string, DiskFile>()): AsyncGenerator<BackupFile> {
    const device = await openDevice(source.factory, source.vaultId);
    const file = (category: BackupFile['source'], path: string, bytes: Uint8Array): BackupFile => ({ source: category, path, bytes });
    const record = (category: BackupFile['source'], path: string, value: unknown) => file(category, path + '.json', json(value));
    const worker = (entry: BackupFile): BackupFile => ({ ...entry, worker: true });
    try {
        const limit = source.snapshotJsonLimit ?? Infinity;
        async function inPlace(entry: DiskFile) {
            if (!left.has(entry.path)) left.set(entry.path, entry);
            source.leftInPlace?.(entry.path);
            return record('names', 'left-in-place/' + await name(entry.path), entry);
        }
        const catalog = await device.catalog();
        const { index, stream, table } = catalog;
        if (stream !== undefined) check(stream && (natural(stream.cursor) && natural(stream.nextOut) && typeof stream.synced === 'boolean'), 'stream position');
        if (table !== undefined) check(table && natural(table.cursor), 'table position');
        for (const [id, entry] of index.names)
            check(id && entry && visiblePath(entry.p) && (entry.d === undefined || typeof entry.d === 'string') &&
                (entry.t === undefined || natural(entry.t)), 'index name ' + id);
        const resolved = places(index.names);
        yield record('names', 'index', [...index.names].map(([id, entry]) => [id, entry, resolved.get(id)]));
        const editors = [...source.editors()];
        for (const view of editors) {
            check(view && typeof view.view === 'string' && view.view && visiblePath(view.path) && typeof view.text === 'string', 'editor buffer');
            yield record('editors', await name(view.view), { view: view.view, path: view.path, text: view.text });
            yield file('editors', await name(view.view) + '.md', text(view.text));
        }
        for (const entry of await source.files.list()) {
            check(visiblePath(entry.path), 'file name');
            if (!validVaultPath(entry.path) || entry.size > limit) { yield await inPlace(entry); continue }
            const bytes = await source.files.readBinary(entry.path);
            const after = await source.files.stat(entry.path);
            check(after && entry.size === bytes.length && after.size === entry.size && after.mtime === entry.mtime, 'changed file ' + entry.path);
            yield file('files', entry.path, bytes);
        }
        for await (const copy of source.privateFiles()) {
            if ('left' in copy) { yield await inPlace(copy.left); continue }
            check(visiblePath(copy.path), 'private copy path');
            yield file('copies', 'scratch/' + copy.path, copy.bytes);
        }

        // Keep all replica rows, including both queues, path maps and pending
        // filesystem journals. Credentials are intentionally outside this export.
        for await (const [key, value] of device.records()) {
            yield record('queues', await name(key), { key, value });
        }

        const projection = catalog.migrated ? new Map<string, unknown>() : await device.preTable(await nameKey(source.naming.first, source.naming.vault));
        const noteIds = new Set(catalog.noteIds);
        for (const key of projection.keys()) if (key.startsWith('table/note-state/')) noteIds.add(key.slice(17));
        const queues = new Map<string, typeof catalog.outbox>();
        for (const row of catalog.outbox) {
            const updates = queues.get(row.doc) ?? [];
            updates.push(row);
            queues.set(row.doc, updates);
        }
        for (const id of noteIds) {
            let path = index.names.get(id)?.p;
            try {
                const note = await device.note(id, projection, queues.get(id) ?? []), state = note.entry;
                path = state?.row?.path ?? state?.diskPath ?? state?.change?.path ?? path;
                const updates = [note.body, note.oldBase, state?.baseState, state?.intended, state?.unpublished?.update, ...note.queue.map(q => q.data)]
                    .filter(value => value !== undefined);
                check(updates.every(value => value instanceof Uint8Array), 'note update ' + id);
                const body = updates.length ? combinedState(updates).text : undefined;
                if (state?.row) check(visiblePath(state.row.path) && state.row.kind === 'note' && natural(state.row.seq) &&
                    (state.row.deleted === null || natural(state.row.deleted)), 'note row ' + id);
                if (state?.baseState && state.baseStat) check(await noteHash(noteText(state.baseState)) === state.baseStat.hash, 'note disk agreement ' + id);
                if (state?.heldText !== undefined) {
                    check(typeof state.heldText === 'string', 'held note ' + id);
                    yield file('copies', await name(id) + '-held.md', text(state.heldText));
                }
                if (body !== undefined) yield file('copies', await name(id) + '-replica.md', text(body));
                const indexName = index.names.get(id);
                const deleted = state?.row ? state.row.deleted !== null : indexName?.d !== undefined;
                if (deleted) {
                    // The accepted deletion's text excludes private outbox updates.
                    const last = note.body ?? state?.baseState ?? note.oldBase;
                    const lastText = last === undefined ? undefined : noteText(last);
                    yield record('deleted', await name(id), { id, path: state?.row?.path ?? indexName?.p ?? path,
                        deletedAt: state?.row?.deleted ?? indexName?.t, text: lastText });
                    if (lastText !== undefined) yield file('deleted', await name(id) + '.md', text(lastText));
                }
                // Read the recorded endpoints too. A move may have landed between a
                // planner intent and its acknowledgement, with the old path absent.
                for (const p of new Set([state?.diskPath ?? state?.change?.path ?? path, note.intendedWrite?.path, note.intendedWrite?.kind === 'move' ? note.intendedWrite.from : undefined])) {
                    if (!validVaultPath(p) || left.has(p)) continue;
                    const observation = await readFile(source.files, p);
                    check(observation.kind !== 'unreadable', 'note observation ' + p);
                    yield record('names', await name(id) + '-' + await name(p), { id, path: p, kind: observation.kind,
                        hash: observation.kind === 'text' ? await noteHash(observation.text) : undefined });
                }
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                throw Error((path && !message.startsWith(path + ': ') ? path + ': ' : '') +
                    message + '. Start the move from another device.');
            }
        }

        const attachmentIds = new Set(catalog.attachmentIds);
        if (table?.intent) attachmentIds.add(table.intent.file);
        const versions = new Map<string, { ref: AttachmentRef; required: boolean; paths: Map<string, number | null> }>();
        const addRef = async (ref: AttachmentRef, path: string | undefined, required: boolean, deletedAt: number | null = null) => {
            check(ref && typeof ref.h === 'string' && natural(ref.n) && Array.isArray(ref.c) &&
                (ref.s === undefined || ref.s === 1 && typeof ref.u === 'string' && !!ref.u), 'attachment reference');
            const encoded = JSON.stringify([ref.h, ref.n, ref.c, ref.s, ref.s === 1 ? ref.u : undefined]);
            const version = versions.get(encoded) ?? { ref, required: false, paths: new Map<string, number | null>() };
            required &&= path === undefined || validVaultPath(path);
            if (required && !version.required) version.ref = ref;
            version.required ||= required;
            if (path && (!version.paths.has(path) || deletedAt !== null)) version.paths.set(path, deletedAt);
            versions.set(encoded, version);
            return name(encoded);
        };
        for (const key of projection.keys()) if (key.startsWith('table/legacy/')) attachmentIds.add(key.slice(13));
        for (const id of attachmentIds) {
            const attachment = await device.attachment(id, projection), parked = await device.parked(id);
            const { row, pending, legacy, intent } = attachment;
            if (row) {
                check(visiblePath(row.path) && natural(row.seq) && (row.deleted === null || natural(row.deleted)), 'attachment row ' + id);
                const version = await addRef(row.bytes, row.path, row.deleted === null, row.deleted);
                if (row.deleted !== null) yield record('deleted', 'attachment-' + await name(id), { ...row, storage: 'attachments/' + version + '.json' });
            }
            if (pending) {
                check(pending.request?.file === id && pending.packet instanceof Uint8Array, 'attachment queue ' + id);
                await addRef(pending.request.data.bytes, pending.request.data.path, pending.request.t !== 'del', row?.deleted);
            }
            if (legacy) await addRef(legacy.bytes, legacy.path, !row && !legacy.removed);
            if (parked) await addRef(parked, parked.path ?? row?.path ?? attachment.local?.path, !row);
            if (intent?.kind === 'park' || intent?.kind === 'write')
                await addRef(intent.kind === 'park' ? intent.saved : intent.data.bytes, intent.path,
                    !row || row.deleted === null && row.seq <= intent.seq);
            yield record('names', 'attachment-' + await name(id), attachment);
        }
        for (const id of catalog.unclassified) {
            const legacy = await device.legacyUpload(id);
            const queue = queues.get(id) ?? [];
            for (const ref of attachmentVersions([legacy.state, ...queue.map(row => row.data)].filter((u): u is Uint8Array => u !== undefined)))
                await addRef(ref, index.names.get(id)?.p ?? legacy.meta?.diskPath,
                    queue.length > 0 || !catalog.migrated && index.names.get(id)?.d === undefined, index.names.get(id)?.t);
        }
        async function bytesFor(ref: AttachmentRef) {
            if (ref.n > limit) return;
            const bytes = (ref.u ? await device.stagedBytes(ref.u) : undefined) ?? await full?.attachment(ref);
            if (bytes !== undefined) check(bytes instanceof Uint8Array && await verifyAttachment({ ...ref, u: ref.u ?? ref.h }, bytes, source.naming), 'attachment body ' + ref.h);
            return bytes;
        }
        const byStage = new Map([...versions.values()].map(version => [version.ref.u, version]));
        for (const key of catalog.staged) {
            const id = key.slice(key.lastIndexOf('/') + 1), version = byStage.get(id);
            if (version?.paths.size && ![...version.paths.keys()].some(validVaultPath)) continue;
            if (!version || version.ref.n > limit) throw Error('Cannot verify staged attachment ' + (version?.paths.keys().next().value ?? id) + '. Keep the original device and its private copy.');
            if (key.startsWith('table/blob/')) {
                const bytes = await device.stagedBytes(id);
                check(bytes && await device.stageMarker(id) === true && await verifyAttachment({...version.ref,u:id}, bytes, source.naming), 'staged blob ' + key);
                yield file('attachments', 'staged/' + await name(id), bytes);
            } else {
                check(catalog.staged.includes('table/blob/' + id), 'stage marker ' + key);
                yield record('queues', await name(key), {key, value:true});
            }
        }

        if (source.historyId !== undefined) {
            const history = await openHistory(source.factory, source.historyId);
            try {
                for (const entry of await history.records()) {
                    yield record('history', 'local/' + await name(entry.id), entry);
                    yield file('history', 'local/' + await name(entry.id) + '.md', text(await history.text(entry.id)));
                }
            } finally { history.close() }
        }
        if (!full) return;
        for await (const version of full.backedHistory([...noteIds])) {
            check(version && version.id && typeof version.text === 'string' && natural(version.takenAt), 'backed-up History');
            yield worker(record('history', 'backed/' + await name(version.id), version));
            yield worker(file('history', 'backed/' + await name(version.id) + '.md', text(version.text)));
        }

        for (const [id, entry] of index.snapshots) {
            const parts = await full.snapshotParts(id, entry);
            const opened = await openSnapshot(id, entry, parts, source.naming.vault, epoch => full.keyFor(epoch), full.snapshotJsonLimit);
            const attachments: { id: string; path: string; body: string; storage: string }[] = [];
            for (const { id: attachmentId, path, ref } of opened.attachments) {
                const version = 'attachments/' + await addRef(ref, path, false);
                attachments.push({ id: attachmentId, path, body: version + '.bin', storage: version + '.json' });
            }
            yield worker(record('snapshots', id + '/snapshot', { ...entry, attachments }));
            for (const [part, bytes] of parts.entries()) yield worker(file('snapshots', id + '/parts/' + part, bytes));
            for (const note of opened.notes) if (validVaultPath(note.path)) yield worker(file('snapshots', id + '/files/' + note.path, text(note.text)));
        }
        for (const [key, { ref, required, paths }] of versions) {
            const skipped = paths.size > 0 && ![...paths.keys()].some(validVaultPath);
            const version = await name(key), bytes = skipped ? undefined : await bytesFor(ref);
            if (required && ref.n <= limit) check(bytes !== undefined, 'required attachment body ' + ([...paths.keys()].join(', ') || ref.h));
            if (bytes === undefined) {
                yield worker(record('attachments', version, { ...ref, status: skipped ? 'unsupported vault path' : ref.n > limit ? 'over opening allowance' : 'no longer stored',
                    references: [...paths].map(([path, deletedAt]) => ({ path, deletedAt })) }));
            } else {
                yield worker(record('attachments', version, ref));
                yield worker(file('attachments', version + '.bin', bytes));
            }
        }
    } finally { device.close() }
}

export const captureLegacy = (source: LegacyBackupSource) => capture(source, source);

function backup(source: LegacyPrivateSource, destination: BackupDestination, full?: LegacyBackupSource) {
    const left = new Map<string, DiskFile>();
    return writeBackup(async function*(remote) {
        yield* capture(source, remote ? full : undefined, left);
        for (const entry of left.values()) {
            const now = await source.files.stat(entry.path);
            check(now?.mtime === entry.mtime && now.size === entry.size, 'changed file ' + entry.path);
        }
    }, destination, full ? 'full' : 'returning device');
}
export function writeReturningBackup(source: LegacyPrivateSource, destination: BackupDestination) {
    return backup(source, destination);
}

export function writeLegacyBackup(source: LegacyBackupSource, destination: BackupDestination) {
    return backup(source, destination, source);
}
