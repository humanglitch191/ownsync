import type {Opened} from "./seal.ts";

// A splice is always relative to one complete checkpoint, never to another splice.
// Use JS string offsets to preserve every UTF-16 code unit, including lone surrogates.
export const MAX_EDIT_UNITS = 4096;
export const MIN_CHECKPOINT_UNITS = 256 * 1024;
export type NoteSplice = [prefix: number, removed: number, insert: string];

export function packCheckpointNote(head:Opened, length:number, splice:NoteSplice) {
    const manifest = new TextEncoder().encode(JSON.stringify([{...head,content:""},length,splice]));
    const body = new Uint8Array(manifest.length+1);
    body[0] = 2;
    body.set(manifest,1);
    return body;
}

// Count the escaped UTF-8 bytes without first allocating an arbitrarily expanded
// JSON string. A batch boundary must never split a valid surrogate pair.
export function escapedNoteBytes(value:string): number {
    const encoder=new TextEncoder();
    let bytes=0;
    for (let start=0; start<value.length;) {
        let end=Math.min(start+8192,value.length);
        const last=value.charCodeAt(end-1), next=value.charCodeAt(end);
        if (last>=0xd800 && last<=0xdbff && next>=0xdc00 && next<=0xdfff) end--;
        bytes+=encoder.encode(JSON.stringify(value.slice(start,end))).length-2;
        start=end;
    }
    return bytes;
}

export function noteSplice(base: string, next: string): NoteSplice | undefined {
    if (Math.abs(base.length - next.length) > MAX_EDIT_UNITS) return;
    const common = Math.min(base.length, next.length);
    let prefix = 0, suffix = 0;
    while (prefix < common && base.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix++;
    while (suffix < common - prefix &&
        base.charCodeAt(base.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)) suffix++;
    const removed = base.length - prefix - suffix, inserted = next.length - prefix - suffix;
    if (removed > MAX_EDIT_UNITS || inserted > MAX_EDIT_UNITS) return;
    return [prefix, removed, next.slice(prefix, next.length - suffix)];
}

export function validSplice(value: unknown): value is NoteSplice {
    if (!Array.isArray(value) || value.length !== 3) return false;
    const [prefix, removed, insert] = value as unknown[];
    return typeof prefix === "number" && Number.isSafeInteger(prefix) && prefix >= 0 &&
        typeof removed === "number" && Number.isSafeInteger(removed) &&
        removed >= 0 && removed <= MAX_EDIT_UNITS && typeof insert === "string" && insert.length <= MAX_EDIT_UNITS;
}

export function applyNoteSplice(base: string, splice: NoteSplice): string {
    if (!validSplice(splice) || splice[0] > base.length - splice[1]) throw Error("Invalid checkpoint splice");
    return base.slice(0, splice[0]) + splice[2] + base.slice(splice[0] + splice[1]);
}
