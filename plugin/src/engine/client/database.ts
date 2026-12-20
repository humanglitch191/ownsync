import type {HeadListRef} from "./headList";
import {UpgradeCheck, type UpgradeProgress} from "./upgrade.ts";
// The key determines the row type. IndexedDB does not carry that type in its API.
function readRow<T>(store: IDBObjectStore, key: string): IDBRequest<T | undefined> {
    return store.get(key) as IDBRequest<T | undefined>;
}

function abortError(tx: IDBTransaction, failure?: unknown): Error {
    if (failure instanceof Error) return failure;
    if (failure != null) return Object.assign(Error("Local transaction failed"), {cause: failure});
    return tx.error ?? Error('Local transaction aborted');
}

interface Joined {
    key: string;
    change: (old: unknown) => {put?: unknown; remove?: true; result: unknown};
    resolve: (result: unknown) => void;
    reject: (error: unknown) => void;
}

// These are the possible path claims in attach(), including an interrupted move.
// Index authoritative fields so pre-upgrade rows also participate in collision checks.
const claimFields = ['base.path', 'previousPath', 'placement.path', 'intent.base.path'];

// Only V1 replicas use this compact projection. A subsequent write always
// projects the item in the same transaction, including writes behind a checkpoint.
const side = 'itemClaims';
// Only actual v1/v2 transitions create this empty store. Absence of a
// receipt means retry, even after a crash immediately after versionchange.
const upgradeStore = 'upgradeCheck';
const invalidationKey = 'invalidation';
const itemEnd = 'item/\uffff';

interface ClaimRow {
    base?: {vault?: string; path?: string};
    previousPath?: string;
    placement?: {path?: string};
    intent?: {base?: {path?: string}};
    dirty?: boolean;
    attempts?: unknown[];
    replacement?: unknown;
    pendingVault?: string;
}

function paths(row: ClaimRow | undefined) {
    return [row?.base?.path, row?.previousPath, row?.placement?.path, row?.intent?.base?.path];
}

// Each entry starts empty. A string identifies the sole witnessed key, and
// null records two distinct claimants. Keep no row contents between callbacks.
type Witnesses = Map<string, string | null | undefined>;
type LookupMode = 'lookup' | 'active' | 'pending';

function scanClaims(kv: IDBObjectStore, through: string | undefined, vault: string, wanted: Witnesses, finish?: () => void) {
    const scan = kv.openCursor(IDBKeyRange.bound(through ?? 'item/', itemEnd, through !== undefined));
    scan.onsuccess = () => {
        const cursor = scan.result;
        if (!cursor) { finish?.(); return; }
        const row = cursor.value as ClaimRow | undefined;
        if (row?.base?.vault === vault) {
            const key = String(cursor.key);
            for (const path of paths(row)) {
                if (path === undefined || !wanted.has(path)) continue;
                const old = wanted.get(path);
                wanted.set(path, old === undefined || old === key ? key : null);
            }
        }
        cursor.continue();
    };
}

function pending(row: ClaimRow) {
    return row.dirty || row.attempts?.length || row.placement || row.intent || row.replacement;
}

interface Projection {
    vault: string | undefined;
    paths: (string | undefined)[];
    pending: boolean;
}

// Snapshot only the scalar projection inputs before a callback can mutate its row.
function projection(row: unknown): Projection | undefined {
    if (!row || typeof row !== 'object') return undefined;
    const claim = row as ClaimRow;
    return {vault: claim.base?.vault, paths: paths(claim), pending: !!pending(claim)};
}

function sameProjection(a: Projection, b: Projection) {
    return a.vault === b.vault && a.pending === b.pending && a.paths.every((path, i) => path === b.paths[i]);
}

function project(store: IDBObjectStore, key: string, row: ClaimRow | undefined) {
    const vault = row?.base?.vault;
    const claims = paths(row).filter((p): p is string => typeof p === 'string').map(path => [vault, path]);
    store.put({claims, pendingVault: row && pending(row) ? vault : undefined}, key);
}

function writeScope(db: IDBDatabase, items: boolean) {
    return items && db.objectStoreNames.contains(side) ? ['kv', side] : ['kv'];
}

function removeRow(kv: IDBObjectStore, key: string) {
    kv.delete(key);
    if (key.startsWith('item/') && kv.transaction.objectStoreNames.contains(side))
        kv.transaction.objectStore(side).delete(key);
}

function putRow(kv: IDBObjectStore, key: string, value: unknown, before?: Projection) {
    if (key.startsWith('item/') && value && typeof value === 'object') {
        const row = value as ClaimRow;
        if (pending(row))
            value = {...row, pendingVault: row.base?.vault};
        else if ('pendingVault' in row) {
            const {pendingVault, ...rest} = row;
            value = rest;
        }
    }
    kv.put(value, key);
    if (key.startsWith('item/') && kv.transaction.objectStoreNames.contains(side)) {
        const after = projection(value);
        if (!(before && after && sameProjection(before, after)))
            project(kv.transaction.objectStore(side), key, value as ClaimRow | undefined);
    }
}

/** Each callback runs inside the get success event of one strict read/write
 * transaction. There is no await between reading the old row and replacing it.
 * The returned promise publishes the result only on transaction completion. */
export class ClientDatabase {
    private readonly connection: Promise<IDBDatabase>;

    upgrade?: UpgradeCheck;
    private upgradeBlocked = false;
    private upgradeInvalidation?: string;
    get checkingUpgrade() { return this.upgradeBlocked || !!this.upgrade; }

    constructor(name: string, factory: IDBFactory = indexedDB, onUpgrade?: (state: UpgradeProgress) => void,
                onVerifiedReceipt?: () => void) {
        const report = (state: UpgradeProgress) => {
            try { onUpgrade?.(state); } catch { /* A display failure must never abort a transaction. */ }
        };
        const begin = () => {
            if (onUpgrade && !this.upgrade) this.upgrade = new UpgradeCheck(report);
        };
        this.connection = new Promise((resolve, reject) => {
            const request = factory.open(name, 3);
            request.onblocked = event => {
                this.upgradeBlocked = !!onUpgrade && (event.oldVersion === 1 || event.oldVersion === 2);
                report({phase:'blocked', checked:0, pending:0, issues:0});
            };
            request.onupgradeneeded = event => {
                this.upgradeBlocked = false;
                if (event.oldVersion === 1 || event.oldVersion === 2) {
                    begin();
                    request.result.createObjectStore(upgradeStore);
                }
                if (event.oldVersion === 2) return; // Already fully indexed.
                if (event.oldVersion === 1) {
                    const store = request.result.createObjectStore(side);
                    store.createIndex('claims', 'claims', {multiEntry: true});
                    store.createIndex('pendingVault', 'pendingVault');
                    return;
                }
                const kv = request.result.createObjectStore('kv');
                for (const field of claimFields) kv.createIndex(field, ['base.vault', field]);
                kv.createIndex('pendingVault', 'pendingVault');
            };
            request.onerror = () => reject(request.error ?? Error("Local database open failed"));
            request.onsuccess = () => {
                const db = request.result;
                db.onversionchange = () => db.close();
                const readUpgrade = (onUpgrade || onVerifiedReceipt) && db.objectStoreNames.contains(upgradeStore);
                const resume = readUpgrade && !this.upgrade;
                const indexed = db.objectStoreNames.contains(side);
                if (!indexed && !readUpgrade) { resolve(db); return; }
                // Remember a durable complete projection once. A missing or
                // unreadable marker keeps every write projecting.
                const failed = () => {
                    if (resume) begin();
                    this.upgrade?.issue('checkpoint','checkpoint');
                    resolve(db);
                };
                try {
                    const tx = db.transaction([...(indexed ? [side] : []), ...(readUpgrade ? [upgradeStore] : [])]);
                    let complete = false;
                    if (indexed) {
                        const through = readRow<string>(tx.objectStore(side), 'through');
                        through.onsuccess = () => { complete = through.result === itemEnd; };
                    }
                    const store = readUpgrade ? tx.objectStore(upgradeStore) : undefined;
                    const receipt = store && resume ? readRow<boolean>(store, 'verified') : undefined;
                    const invalidation = store && readRow<string>(store, invalidationKey);
                    tx.oncomplete = () => {
                        if (complete) this.indexedAll = true;
                        this.upgradeInvalidation = invalidation?.result;
                        if (receipt?.result === true) {
                            try { onVerifiedReceipt?.(); } catch { /* Display callbacks do not control opening. */ }
                        } else if (receipt) begin();
                        resolve(db);
                    };
                    tx.onabort = failed;
                } catch { failed(); }
            };
        });
        void this.connection.catch(() => {
            if (this.checkingUpgrade) {
                begin();
                this.upgrade?.issue('open','open');
                this.upgrade?.finish();
            }
            this.upgradeBlocked = false;
            this.upgrade = undefined;
        });
    }

    async finishUpgrade(failed = false) {
        const check = this.upgrade;
        if (!check) return;
        this.upgrade = undefined;
        if (failed) check.issue('mapping','scan');
        try {
            const db = await this.connection;
            if (!check.issues && db.objectStoreNames.contains(side) && !this.indexedAll) check.issue('receipt','receipt');
            if (check.issues) await this.invalidateUpgradeReceipt(db);
            else {
                // A pass overlapping an invalidation cannot certify the replica.
                // Leave any receipt written by a newer check alone.
                const saved = await new Promise<boolean>((resolve, reject) => {
                    const tx = db.transaction(upgradeStore, 'readwrite', {durability: 'strict'});
                    const store = tx.objectStore(upgradeStore);
                    const invalidation = readRow<string>(store, invalidationKey);
                    let current = false;
                    invalidation.onsuccess = () => {
                        current = invalidation.result === this.upgradeInvalidation;
                        if (current) store.put(true, 'verified');
                    };
                    tx.oncomplete = () => resolve(current);
                    tx.onabort = () => reject(abortError(tx));
                });
                if (!saved) check.issue('receipt','receipt');
            }
        } catch {
            if (!check.issues) {
                check.issue('receipt','receipt');
                // Another window may have committed a receipt before this write failed.
                try { await this.invalidateUpgradeReceipt(await this.connection); } catch { /* Advisory storage is unavailable. */ }
            }
        }
        check.finish();
    }

    private invalidateUpgradeReceipt(db: IDBDatabase) {
        const token = crypto.randomUUID();
        return new Promise<void>((resolve, reject) => {
            const tx = db.transaction(upgradeStore, 'readwrite', {durability: 'strict'});
            const store = tx.objectStore(upgradeStore);
            store.put(token, invalidationKey);
            store.delete('verified');
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(abortError(tx));
        });
    }

    // The final checkpoint commits atomically with its claims. Only then can
    // the old item tell us what is already indexed without another read.
    private snapshot(db: IDBDatabase, key: string, old: unknown) {
        if (!this.indexedAll || !key.startsWith('item/') || !db.objectStoreNames.contains(side)) return undefined;
        return projection(old);
    }

    async update<T, R>(key: string, change: (old: T | undefined) => {
        put?: T; remove?: true; result: R
    }): Promise<R> {
        const db = await this.connection;
        return new Promise((resolve, reject) => {
            const tx = db.transaction(writeScope(db, key.startsWith('item/')), 'readwrite', {durability: 'strict'});
            const kv = tx.objectStore('kv');
            let result: R, failure: unknown;
            tx.onabort = () => reject(abortError(tx, failure));
            tx.oncomplete = () => resolve(result);
            const request = readRow<T>(kv,key);
            request.onsuccess = () => {
                try {
                    const before = this.snapshot(db, key, request.result);
                    const next = change(request.result);
                    result = next.result;
                    if (next.remove) removeRow(kv, key);
                    else if ('put' in next) putRow(kv, key, next.put, before);
                } catch (err) {
                    failure = err;
                    tx.abort();
                }
            };
        });
    }

    /** Retire received bytes only if this item still owns a verified file and has no private work. */
    async removeIf<T>(key:string,related:string[],allowed:(row:T|undefined)=>boolean):Promise<boolean>{
        const db=await this.connection;
        return new Promise((resolve,reject)=>{
            const tx=db.transaction(writeScope(db,related.some(k=>k.startsWith('item/'))),'readwrite',{durability:'strict'}),kv=tx.objectStore('kv');
            const request=readRow<T>(kv,key);
            let removed=false,failure:unknown;
            request.onsuccess=()=>{
                try{
                    if(!allowed(request.result))return;
                    for(const k of related)removeRow(kv,k);
                    removed=true;
                }catch(e){failure=e;tx.abort()}
            };
            tx.oncomplete=()=>resolve(removed);
            tx.onabort=()=>reject(abortError(tx, failure));
        });
    }

    /** Pin the first complete reference and cache its pages in the same transaction. */
    async cacheInventory(prefix:string,ref:HeadListRef,pages:ReadonlyMap<string,Uint8Array>):Promise<HeadListRef>{
        const db=await this.connection, key=prefix+ref.epoch, latest=prefix+'epoch';
        return new Promise((resolve,reject)=>{
            const tx=db.transaction('kv','readwrite',{durability:'strict'}),kv=tx.objectStore('kv');
            const first=kv.openCursor(key),current=readRow<number>(kv,latest);
            let winner=ref;
            current.onsuccess=()=>{
                if(current.result!==undefined && current.result>ref.epoch){tx.abort();return}
                if(first.result){
                    winner=(first.result as Omit<IDBCursorWithValue, "value"> & {readonly value: HeadListRef}).value;
                    if(!winner || winner.opening!==ref.opening || winner.seq!==ref.seq ||
                        winner.chunks.length!==ref.chunks.length || winner.chunks.some((id,i)=>id!==ref.chunks[i]))return;
                }else kv.put(ref,key);
                for(const [id,bytes] of pages)kv.put(bytes,key+'/'+id);
                if(current.result===ref.epoch)return;
                kv.put(ref.epoch,latest);
                const scan=kv.openKeyCursor(IDBKeyRange.bound(prefix,prefix+'\uffff'));
                scan.onsuccess=()=>{
                    const cursor=scan.result;
                    if(!cursor)return;
                    const [epoch]=String(cursor.key).slice(prefix.length).split("/");
                    if(Number(epoch)<ref.epoch)kv.delete(cursor.key);
                    cursor.continue();
                };
            };
            tx.oncomplete=()=>resolve(winner);
            tx.onabort=()=>reject(tx.error??Error('Rotation epoch superseded'));
        });
    }

    async entries<T>(prefix: string | IDBKeyRange): Promise<T[]> {
        const db = await this.connection;
        return new Promise((resolve, reject) => {
            const tx = db.transaction('kv');
            const req = tx.objectStore('kv').getAll(typeof prefix==='string' ? IDBKeyRange.bound(prefix, prefix + '\uffff') : prefix) as IDBRequest<T[]>;
            tx.onabort = () => reject(abortError(tx));
            tx.oncomplete = () => resolve(req.result);
        });
    }

    async uniquePathKey(vault: string, path: string, mode: LookupMode = 'lookup'): Promise<string | undefined> {
        const db = await this.connection;
        if (db.objectStoreNames.contains(side)) return this.progressiveLookup(db, vault, path, mode);
        return new Promise((resolve, reject) => {
            const tx = db.transaction('kv'), kv = tx.objectStore('kv');
            const reads = claimFields.map(field => kv.index(field).getAllKeys([vault, path], 2));
            tx.onabort = () => reject(abortError(tx));
            tx.oncomplete = () => {
                const claims = new Set(reads.flatMap(read => read.result));
                const [key] = claims;
                resolve(claims.size === 1 && typeof key === 'string' ? key : undefined);
            };
        });
    }

    private pendingProofs?: {vault: string; paths: Witnesses};

    private async progressiveLookup(db: IDBDatabase, vault: string, path: string, mode: LookupMode) {
        // Unindexed rows only disappear or become indexed. Once we have scanned
        // the suffix, this is the only legacy key that could still claim this
        // path. Recheck it and all indexed claims in one snapshot on reuse.
        type Proof = {vault: string; path: string; key?: string};
        let witness: Proof | undefined;
        const result = await new Promise<string | undefined>((resolve, reject) => {
            const tx = db.transaction(['kv', side]), kv = tx.objectStore('kv'), store = tx.objectStore(side);
            const indexed = store.index('claims').getAllKeys([vault, path], 2);
            const progress = readRow<string>(store, 'through');
            const proof = readRow<Proof>(store, 'lastPath');
            let legacy: string | undefined, ambiguous = false;
            const claims = (row: ClaimRow | undefined) => row?.base?.vault === vault && paths(row).includes(path);
            proof.onsuccess = () => {
                if (indexed.result.length > 1 || progress.result === itemEnd) return;
                const saved = proof.result;
                if (saved?.vault === vault && saved.path === path) legacy = saved.key;
                else if (mode === 'pending') {
                    const batch = this.pendingProofs;
                    if (batch?.vault !== vault || !batch.paths.has(path) || batch.paths.get(path) === null) {
                        ambiguous = true;
                        return;
                    }
                    legacy = batch.paths.get(path) ?? undefined;
                } else {
                    const wanted: Witnesses = new Map([[path, undefined]]);
                    scanClaims(kv, progress.result, vault, wanted, () => {
                        const key = wanted.get(path);
                        ambiguous = key === null;
                        legacy = key ?? undefined;
                        if (!ambiguous && mode === 'active') witness = {vault, path, key: legacy};
                    });
                    return;
                }
                if (legacy) {
                    const candidate = readRow<ClaimRow>(kv, legacy);
                    candidate.onsuccess = () => { if (!claims(candidate.result)) legacy = undefined; };
                }
            };
            tx.onabort = () => reject(abortError(tx));
            tx.oncomplete = () => {
                const matches = new Set(indexed.result);
                if (legacy) matches.add(legacy);
                resolve(!ambiguous && matches.size === 1 ? String([...matches][0]) : undefined);
            };
        });
        if (witness) {
            // Keep only the last active path. A crash here just costs a rescan.
            await new Promise<void>((resolve, reject) => {
                const tx = db.transaction(side, 'readwrite');
                tx.objectStore(side).put(witness, 'lastPath');
                tx.oncomplete = () => resolve();
                tx.onabort = () => reject(abortError(tx));
            });
        }
        return result;
    }

    private indexedAll = false;

    /** One checkpoint per mapping page. Opening writes usually already cover
     * these keys. Repair holes from authoritative rows under the write lock. */
    async indexNextPage() {
        const db = await this.connection;
        if (this.indexedAll || !db.objectStoreNames.contains(side)) return;
        const count = 128;
        this.indexedAll = await new Promise<boolean>((resolve, reject) => {
            const tx = db.transaction(['kv', side], 'readwrite'), kv = tx.objectStore('kv'), store = tx.objectStore(side);
            let complete = false;
            const through = readRow<string>(store, 'through');
            through.onsuccess = () => {
                if (through.result === itemEnd) { complete = true; return; }
                const range = IDBKeyRange.bound(through.result ?? 'item/', itemEnd, !!through.result);
                const keys = kv.getAllKeys(range, count), indexed = store.getAllKeys(range, count);
                indexed.onsuccess = () => {
                    const covered = new Set(indexed.result);
                    const missing = keys.result.filter(key => !covered.has(key));
                    const repair = (n: number) => {
                        const key = missing[n];
                        if (key === undefined) {
                            complete = keys.result.length < count;
                            store.put(complete ? itemEnd : keys.result[count-1], 'through');
                            return;
                        }
                        const row = readRow<ClaimRow>(kv, String(key));
                        row.onsuccess = () => { project(store, String(key), row.result); repair(n+1); };
                    };
                    repair(0);
                };
            };
            tx.oncomplete = () => resolve(complete);
            tx.onabort = () => reject(abortError(tx));
        });
    }

    async pendingItemKeys(vault: string, limit: number, priority?: {active?: string}): Promise<string[]> {
        if (!(limit >= 1)) return [];
        const db = await this.connection;
        if (priority && db.objectStoreNames.contains(side)) {
            // Recheck every candidate under its item chain later. One suffix scan
            // establishes the possible unindexed owners for the entire batch.
            return new Promise((resolve, reject) => {
                const tx = db.transaction(['kv', side]), store = tx.objectStore(side);
                const index = store.index('pendingVault'), count = Math.min(8, limit);
                const through = readRow<string>(store, 'through');
                const keys = index.getAllKeys(vault, count);
                const rows = index.getAll(vault, count) as IDBRequest<{claims: [string, string][]}[]>;
                const wanted: Witnesses = new Map();
                rows.onsuccess = () => {
                    if (through.result === itemEnd) return;
                    for (const [i, row] of rows.result.entries()) {
                        const path = row.claims[0]?.[1];
                        if (path !== undefined && keys.result[i] !== priority.active) wanted.set(path, undefined);
                    }
                    if (wanted.size) scanClaims(tx.objectStore('kv'), through.result, vault, wanted);
                };
                tx.onabort = () => reject(abortError(tx));
                tx.oncomplete = () => {
                    this.pendingProofs = {vault, paths: wanted};
                    resolve(keys.result.map(String));
                };
            });
        }
        return new Promise((resolve, reject) => {
            const store = db.objectStoreNames.contains(side) ? side : 'kv';
            const tx = db.transaction(store);
            const read = tx.objectStore(store).index('pendingVault').getAllKeys(vault, limit);
            tx.onabort = () => reject(abortError(tx));
            tx.oncomplete = () => resolve(read.result.map(String));
        });
    }

    async keys(prefix: string, limit?: number, after?:string): Promise<string[]> {
        const db = await this.connection;
        return new Promise((resolve, reject) => {
            const tx = db.transaction('kv');
            const keys = tx.objectStore('kv').getAllKeys(IDBKeyRange.bound(after??prefix, prefix + '\uffff',after!==undefined), limit);
            tx.onabort = () => reject(abortError(tx));
            tx.oncomplete = () => resolve(keys.result.map(String));
        });
    }

    /** Rows for the leading keys, in order, from one read-only snapshot. `weigh` must not
     * throw. An unweighable row is reported as undefined and discarded. The limit
     * bounds rows retained in JavaScript, with one extra row allowed for weighing.
     * The first key is always answered. The browser may prefetch additional cursor rows. */
    async rows<T>(keys: readonly string[], limit: number, weigh: (row: T, key: string) => number | undefined): Promise<(T | undefined)[]> {
        const db = await this.connection;
        return new Promise((resolve, reject) => {
            const tx = db.transaction('kv'), kv = tx.objectStore('kv'), rows: (T | undefined)[] = [];
            let held = 0;
            const accept = (row: T | undefined, key: string) => {
                const weight = row === undefined ? undefined : weigh(row, key);
                if (rows.length && held + (weight ?? 0) > limit) return false;
                held += weight ?? 0;
                rows.push(weight === undefined ? undefined : row);
                return true;
            };
            // A cursor lets IndexedDB prefetch consecutive records without giving JS
            // a batch of unknown-size payloads. Recovery can omit keys, and another
            // connection can insert or remove rows after the initial key scan.
            if (keys.length && keys.every((key, i) => !i || key > keys[i-1]!)) {
                const scan = kv.openCursor(IDBKeyRange.bound(keys[0]!, keys[keys.length-1]!));
                scan.onsuccess = () => {
                    const cursor = scan.result;
                    while (rows.length < keys.length && (!cursor || keys[rows.length]! < cursor.key))
                        rows.push(undefined);
                    if (!cursor || rows.length === keys.length) return;
                    const key = keys[rows.length]!;
                    if (cursor.key !== key) {
                        cursor.continue(key);
                        return;
                    }
                    if (accept(cursor.value as T, key) && rows.length < keys.length) cursor.continue();
                };
            } else {
                const next = () => {
                    const key = keys[rows.length];
                    if (key === undefined) return;
                    const request = readRow<T>(kv, key);
                    request.onsuccess = () => { if (accept(request.result, key)) next(); };
                };
                next();
            }
            tx.onabort = () => reject(abortError(tx));
            tx.oncomplete = () => resolve(rows);
        });
    }

    /** A view of this database for opening several items together. The first update of
     * each named key shares a strict transaction with the others that are ready; every
     * later update is an ordinary one. Nobody waits for a slow sibling: updates that
     * arrive during a commit go into the next one. A throwing callback rejects only its
     * own caller. An aborted transaction wrote nothing, so each callback runs again in a
     * transaction of its own and gets its own answer. */
    openings(keys: Iterable<string>): ClientDatabase {
        const first = new Set(keys);
        const ready: Joined[] = [];
        let committing = false;
        const commit = async () => {
            committing = true;
            while (ready.length) {
                const group = ready.splice(0);
                try { await this.commitTogether(group, ready); }
                catch {
                    for (const {key, change, resolve, reject} of group) await this.update(key, change).then(resolve, reject);
                }
            }
            committing = false;
        };
        const update = <T, R>(key: string, change: (old: T | undefined) => {put?: T; remove?: true; result: R}): Promise<R> => {
            if (!first.delete(key)) return this.update(key, change);
            return new Promise<R>((resolve, reject) => {
                ready.push({key, change, resolve, reject} as Joined);
                if (!committing) void commit();
            });
        };
        return Object.create(this, {update: {value: update}}) as ClientDatabase;
    }

    private async commitTogether(group: Joined[], ready: Joined[]): Promise<void> {
        const db = await this.connection;
        return new Promise((resolve, reject) => {
            const tx = db.transaction(writeScope(db, true), 'readwrite', {durability: 'strict'}), kv = tx.objectStore('kv');
            const settle: (() => void)[] = [];
            const read = (joined: Joined) => {
                const request = readRow<unknown>(kv, joined.key);
                request.onsuccess = () => {
                    // Disk callbacks arrive on separate turns. While the transaction
                    // is active, include any newly ready siblings in both the reads
                    // and the abort retry list. Never wait for another file.
                    if (ready.length) {
                        const arrived = ready.splice(0);
                        group.push(...arrived);
                        for (const sibling of arrived) read(sibling);
                    }
                    let next: ReturnType<Joined["change"]>, before: Projection | undefined;
                    try {
                        before = this.snapshot(db, joined.key, request.result);
                        next = joined.change(request.result);
                    } catch (error) { settle.push(() => joined.reject(error)); return; }
                    try {
                        if (next.remove) removeRow(kv, joined.key);
                        else if ('put' in next) putRow(kv, joined.key, next.put, before);
                        settle.push(() => joined.resolve(next.result));
                    } catch { tx.abort(); } // Retry separately, including any partially queued pair of writes.
                };
            };
            tx.onabort = () => reject(abortError(tx));
            tx.oncomplete = () => { for (const done of settle) done(); resolve(); };
            for (const joined of group) read(joined);
        });
    }

    async close() { (await this.connection).close(); }
}
