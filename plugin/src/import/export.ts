import type { SnapshotLedgerEntry } from './legacyTypes';
import { hex, sha256 } from '../../../protocol/ownsync';

// A source may be empty only after its inventory has actually finished.
// For a returning device the inventory covers the unique/private observations first.
export const exportSources = {
    files: 'List visible paths, read bytes and verify each reopened file against the captured digest.',
    names: 'Bind file and document IDs to paths, including duplicate claimants and pending moves.',
    editors: 'Capture every open buffer by view and path before comparing with disk. Verify its exact text.',
    queues: 'Collect both streams, ordered outbox payloads, document and delete states, planner records and outstanding intents.',
    attachments: 'Collect files, parked and staged bodies and legacy uploads. Verify length, version, whole hash and ordered chunk names.',
    copies: 'Collect held text, conflict files, unsent creations and private recovered copies under their individual identities.',
    deleted: 'Collect original path, deletion time and last contents. Preserve the original remaining recovery period.',
    history: 'Read the existing History ID and pair every metadata row with its text. Include required backed-up versions.',
    snapshots: 'Inventory the complete ledger. Verify ordered sealed parts, opened contents and referenced attachment bytes. Label notes-only snapshots.',
} as const;
type Source = keyof typeof exportSources;

// The host computes a digest over each source record's identity, metadata and bytes
// on capture and independently when reopening. Empty maps differ from absent evidence.
export type Inventory = Partial<Record<Source, ReadonlyMap<string, string>>>;
export function checkCollection(expected: Inventory, reopened: Inventory, required: number, available: number) {
    if (!Number.isSafeInteger(required) || !Number.isSafeInteger(available) || required < 0 || available < 0)
        throw Error('Missing export size');
    if (required > available) return { state: 'needs another device' as const, required, shortfall: required - available };
    const incomplete: Source[] = [];
    for (const source of Object.keys(exportSources) as Source[]) {
        const a = expected[source], b = reopened[source];
        if (!a || !b || a.size !== b.size || [...a].some(([id, hash]) => !hash || b.get(id) !== hash)) incomplete.push(source);
    }
    return incomplete.length ? { state: 'incomplete' as const, incomplete } : { state: 'verified' as const };
}

export async function checkSnapshotParts(entry: SnapshotLedgerEntry, parts: readonly Uint8Array[]) {
    if (!entry.parts.length || parts.length !== entry.parts.length || typeof entry.notesOnly !== 'boolean') return false;
    for (const [i, part] of parts.entries()) if (hex(await sha256(part)) !== entry.parts[i]) return false;
    return true;
}

export function recentlyDeleted(deleted: number, now: number) {
    if (!Number.isSafeInteger(deleted) || !Number.isSafeInteger(now) || deleted < 0 || deleted > now)
        throw Error('Unknown original deletion time');
    const expires = deleted + 30 * 86400000;
    return { deleted, expires, remaining: Math.max(0, expires - now) };
}
