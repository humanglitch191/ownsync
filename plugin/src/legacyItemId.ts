export function isLegacyItemId(id: unknown): id is string {
    return typeof id === 'string' && /^(?:[0-9a-f]{16}){1,2}$/.test(id);
}

// Old links and document streams retain the eight-byte source ID.
export function legacyItemId(id: string): string {
    if (!isLegacyItemId(id)) throw Error('Invalid legacy identity.');
    return id.padStart(32, '0');
}
