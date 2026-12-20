import { hex, sha256 } from '../../../protocol/ownsync';
import { visiblePath } from '../core/table/path';
import { checkCollection, exportSources, type Inventory } from './export';

type Source = keyof Inventory;
export interface BackupFile { source: Source; path: string; bytes: Uint8Array; worker?: true }
export interface BackupDirectory {
    list(): Promise<string[]>;
    read(path: string): Promise<Uint8Array>;
}
export interface BackupDestination {
    forMove?(key:string,delta:boolean):Promise<BackupDestination>;
    existing?:{directory:BackupDirectory;location:string};
    available(): Promise<number>;
    // Creates a fresh private directory. Until published its
    // name must identify it as unverified, including after process death.
    begin(): Promise<BackupDirectory & {
        write(path: string, bytes: Uint8Array): Promise<void>;
        publish(): Promise<string>;
        discard(): Promise<void | string>;
        // Set after publish when this attempt's staging folder could not be removed.
        leftover?(): string | undefined;
        location: string;
    }>;
}

const sources = Object.keys(exportSources) as Source[];
const encode = new TextEncoder();
const digest = async (bytes: Uint8Array) => hex(await sha256(bytes));
const empty = () => Object.fromEntries(sources.map(source => [source, new Map<string, string>()])) as Record<Source, Map<string, string>>;
const manifest = 'inventory.json';
type Scope = 'full' | 'returning device';

interface RecordInfo { path: string; size: number; hash: string }
function add(inventory: ReturnType<typeof empty>, files: RecordInfo[], row: RecordInfo) {
    const source = sources.find(s => row.path.startsWith(s + '/'));
    if (!source || !visiblePath(row.path) || inventory[source].has(row.path) ||
        !Number.isSafeInteger(row.size) || row.size < 0 || !/^[a-f0-9]{64}$/.test(row.hash))
        throw Error('Invalid or duplicate backup path: ' + row.path);
    inventory[source].set(row.path, row.hash);
    files.push(row);
}

async function scan(capture: () => AsyncIterable<BackupFile>, write?: (file: BackupFile, row: RecordInfo) => Promise<void>) {
    const inventory = empty(), local = empty(), files: RecordInfo[] = [];
    for await (const file of capture()) {
        const row = { path: file.source + '/' + file.path, size: file.bytes.length, hash: await digest(file.bytes) };
        add(inventory, files, row);
        if (!file.worker) local[file.source].set(row.path, row.hash);
        await write?.(file, row);
    }
    files.sort((a, b) => a.path < b.path ? -1 : Number(a.path > b.path));
    return { inventory, files, local };
}

async function readChecked(directory: BackupDirectory, row: RecordInfo) {
    const bytes = await directory.read(row.path);
    if (bytes.length !== row.size || await digest(bytes) !== row.hash) throw Error('Damaged backup file ' + row.path);
    return bytes;
}

async function verify(directory: BackupDirectory, files: RecordInfo[]) {
    const paths = new Set(await directory.list()), inventory = empty(), checked: RecordInfo[] = [];
    if (!paths.delete(manifest) || paths.size !== files.length) throw Error('Backup inventory does not match destination');
    for (const row of files) {
        if (!paths.delete(row.path)) throw Error('Missing backup file ' + row.path);
        await readChecked(directory, row);
        add(inventory, checked, row);
    }
    return inventory;
}

/** Reopen a backup independently of the legacy store. Notes and attachments are ordinary files. */
// A caller that already holds the manifest bytes passes them so the files are checked against exactly those rows.
export async function openBackup(directory: BackupDirectory, manifestBytes?: Uint8Array) {
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes ?? await directory.read(manifest)));
    if (!raw || typeof raw !== 'object' || !('format' in raw) || raw.format !== 'ownsync-0.2.6' ||
        !('scope' in raw) || (raw.scope !== 'full' && raw.scope !== 'returning device') ||
        !('files' in raw) || !Array.isArray(raw.files)) throw Error('Unsupported backup inventory');
    const files = raw.files as RecordInfo[];
    const expected = empty(), checked: RecordInfo[] = [];
    for (const row of files) add(expected, checked, row);
    return { scope: raw.scope, files: checked, inventory: await verify(directory, checked), read: async (path: string) => {
        const row = checked.find(row => row.path === path);
        if (!row) throw Error('File is outside the verified inventory');
        return readChecked(directory, row);
    } };
}

export type BackupResult =
    | { state: 'verified'; location: string; required: number; partial?: string }
    | { state: 'not verified'; reason: string; required?: number; needsAnotherDevice: boolean; partial?: string };

function outOfSpace(error: unknown) {
    return !!error && typeof error === 'object' && (
        'code' in error && (error.code === 'ENOSPC' || error.code === 'EDQUOT') ||
        'name' in error && error.name === 'QuotaExceededError');
}

function possiblyOutOfSpace(error: unknown) {
    return !!error && typeof error === 'object' && 'code' in error && error.code === 'EMAYBESPACE';
}

/** Stream the removed device's copies once, then reopen every saved file before publish. */
export async function writePrivateExport(destination: BackupDestination, checkCurrent: () => void,
    capture: (write: (path: string, bytes: Uint8Array) => Promise<void>) => Promise<void>) {
    checkCurrent();
    const output=await destination.begin();
    try {
        const files: RecordInfo[] = [], inventory=empty();
        await capture(async (path, bytes) => {
            checkCurrent();
            const row={path:'copies/'+path,size:bytes.length,hash:await digest(bytes)};
            add(inventory,files,row);
            await output.write(row.path,bytes);
        });
        checkCurrent();
        const listing=encode.encode(JSON.stringify({format:'ownsync-0.2.6',scope:'returning device',files}));
        await output.write(manifest,listing);
        await verify(output,files);
        if(await digest(await output.read(manifest))!==await digest(listing))throw Error('Export inventory changed during verification.');
        checkCurrent();
        return await output.publish();
    }catch(error){
        const leftover=await output.discard().catch(()=>output.location);
        const partial=error && typeof error==='object' && 'partial' in error && typeof error.partial==='string'?error.partial:undefined;
        const paths=[...new Set([partial,leftover].filter(Boolean))];
        if(paths.length)throw Object.assign(Error(String(error)+' An unconfirmed export may remain at '+paths.join(' and ')+'.'),{cause:error});
        throw error;
    }
}

export async function writeBackup(capture: (includeWorker: boolean) => AsyncIterable<BackupFile>, destination: BackupDestination, scope: Scope = 'full'): Promise<BackupResult> {
    let output: Awaited<ReturnType<BackupDestination['begin']>> | undefined;
    let required: number | undefined;
    try {
        const available = await destination.available();
        if (!Number.isSafeInteger(available) || available < 0) throw Error('Cannot measure backup space');
        const existing=destination.existing;
        const previous=existing && await openBackup(existing.directory);
        const deferred:RecordInfo[]=[];
        let spaceFailure: Error | undefined;
        let written = 0;
        async function begin(){
            if(!output){
                output=await destination.begin();
                for(const row of deferred)await output.write(row.path,await previous!.read(row.path));
            }
            return output;
        }
        async function write(path: string, bytes: Uint8Array) {
            try { await (await begin()).write(path, bytes); }
            catch (error) {
                const possible = possiblyOutOfSpace(error);
                if (!possible && !outOfSpace(error)) throw error;
                if (error instanceof Error) spaceFailure = error;
                else {
                    const message = error && typeof error === 'object' && 'message' in error ? String(error.message) : String(error);
                    spaceFailure = Object.assign(Error(message), { code: possible ? 'EMAYBESPACE' : 'ENOSPC', cause: error });
                }
            }
        }
        const expected = await scan(() => capture(true), async (file, row) => {
            written += row.size;
            if(previous && !output && previous.inventory[file.source]?.get(row.path)===row.hash){
                deferred.push(row);return;
            }
            if (!spaceFailure && written <= available) await write(row.path, file.bytes);
        });
        // A mover retry after journal clearance can request a private-only backup.
        // Carry forward the already verified Worker history and attachment bodies.
        if(previous?.scope==='full' && scope==='returning device'){
            for(const row of previous.files){
                const source=row.path.split('/')[0] as Source;
                if(expected.inventory[source].has(row.path))continue;
                add(expected.inventory,expected.files,row);written+=row.size;
                if(output && !spaceFailure && written<=available)await write(row.path,await previous.read(row.path));
            }
        }
        const backupScope = previous?.scope === 'full' ? 'full' : scope;
        const unchanged=previous && existing && !output && !spaceFailure && written<=available && previous.scope===backupScope &&
            previous.files.length===expected.files.length;
        const listing = encode.encode(JSON.stringify({ format: 'ownsync-0.2.6', scope: backupScope, files: expected.files }));
        required = written + listing.length;
        // Finish counting after a storage error without retaining or reading the remote files again.
        if(unchanged){
            const current=await scan(()=>capture(false));
            if(checkCollection(expected.local,current.inventory,0,0).state!=='verified')throw Error('Backup inventory changed during verification');
            return {state:'verified',location:existing.location,required};
        }
        if (spaceFailure) throw spaceFailure;
        if (required > available) throw Object.assign(Error('Backup destination is full'), { code: 'ENOSPC' });
        output = await begin();
        await output.write(manifest, listing);
        const reopened = await openBackup(output);
        const current = await scan(() => capture(false));
        if (checkCollection(expected.inventory, reopened.inventory, required, available).state !== 'verified' ||
            checkCollection(expected.local, current.inventory, required, available).state !== 'verified' ||
            await digest(await output.read(manifest)) !== await digest(listing)) throw Error('Backup inventory changed during verification');
        const location = await output.publish();
        const leftover = output.leftover?.();
        return { state: 'verified', location, required, ...(leftover && { partial: leftover }) };
    } catch (error) {
        let partial = error && typeof error === 'object' && 'partial' in error && typeof error.partial === 'string'
            ? error.partial : undefined;
        if (output) try { partial = (await output.discard()) || partial; } catch { partial = output.location }
        const noRoom = outOfSpace(error);
        const needsAnotherDevice = noRoom && scope === 'full';
        let reason = error instanceof Error ? error.message : String(error);
        const size = required === undefined ? undefined : required < 100_000 ? required + ' bytes' :
            (required / 1_000_000).toFixed(1) + ' MB (' + required + ' bytes)';
        if (possiblyOutOfSpace(error)) {
            if (!/[.!?]$/.test(reason)) reason += '.';
            reason += ' This can mean the device is low on storage' + (size ? ': the backup needs about ' + size : '') +
                '. Free up space and try again. If it still fails, report this message.';
            if (scope === 'full') reason += ' You can also start the move from another device with more free storage.';
        } else if (noRoom) {
            if (scope === 'returning device') {
                reason = 'This device ran out of space for the backup. Free up ' + (size ? 'about ' + size : 'space') +
                    ' on this device and try again. Your unsent edits are only on this device, so keep it.';
            } else if (size) {
                reason = 'Backup needs ' + size + '. Start the move from another device.';
            }
        }
        if (partial) reason += ' An unconfirmed backup folder may remain at ' + partial + '.';
        return { state: 'not verified', reason, required, needsAnotherDevice, ...(partial && { partial }) };
    }
}
