declare module 'ownsync:move-reader' {
    // Complete builds return the bundled offline reader; daily builds throw before migration.
    export function loadMoveReader():typeof import('../import/obsidianMove');
}
