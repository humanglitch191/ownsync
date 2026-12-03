import { visiblePath } from '../core/table/path';
import type { DiskFile } from './legacyTypes';
import { planNote, type FileObservation, type NoteCut } from './note';
import type { NoteSource } from './store';

// Compare legacy file claims without changing the spelling preserved on disk.
export const foldPath=(path:string)=>path.toLowerCase();

export interface Files {
    stat(path: string): Promise<DiskFile | undefined>;
    readBinary(path: string): Promise<Uint8Array>;
}
export async function readFile(files: Files, path: string): Promise<FileObservation> {
    if (!visiblePath(path)) return { kind: 'unreadable' };
    try {
        const before = await files.stat(path);
        if (!before) return { kind: 'missing' };
        const bytes = await files.readBinary(path), after = await files.stat(path);
        if (!after || before.size !== bytes.length || after.size !== bytes.length || after.mtime !== before.mtime)
            return { kind: 'unreadable' };
        return { kind: 'text', text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) };
    } catch { return { kind: 'unreadable' } }
}

export async function inspectNote(source: NoteSource, files: Files, cut: NoteCut | null | undefined, editors: readonly string[] = [], reusedPath?: string) {
    const { entry, intendedWrite } = source;
    const path = entry?.diskPath ?? source.oldMeta?.diskPath ?? intendedWrite?.path ?? entry?.change?.path ?? entry?.basePath ?? entry?.row?.path;
    const paths = new Set([path, intendedWrite?.path, intendedWrite?.kind === 'move' ? intendedWrite.from : undefined]);
    const observations = new Map<string, FileObservation>();
    for (const p of paths) if (p !== undefined) observations.set(p, reusedPath !== undefined && foldPath(p) === foldPath(reusedPath) ? { kind: 'missing' } : await readFile(files, p));
    const existing = [...observations.values()].filter(f => f.kind === 'text');
    const ambiguous = existing.length > 1 || [...observations.values()].some(f => f.kind === 'unreadable');
    // A move may have landed before its intent was acknowledged. Check both endpoints.
    const file = ambiguous ? { kind: 'unreadable' as const } : existing[0] ?? (path && observations.get(path) || { kind: 'unreadable' as const });
    return { observations, ...await planNote(source, file, cut, [...editors, ...(ambiguous ? existing.map(f => f.text) : [])]) };
}
