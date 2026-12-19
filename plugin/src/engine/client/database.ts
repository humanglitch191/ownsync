import type {HeadListRef} from "./headList";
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

function putRow(kv: IDBObjectStore, key: string, value: unknown) {
    if (key.startsWith('item/') && value && typeof value === 'object') {
        const row = value as {base?: {vault?: string}; dirty?: boolean; attempts?: unknown[];
            placement?: unknown; intent?: unknown; replacement?: unknown; pendingVault?: string};
        if (row.dirty || row.attempts?.length || row.placement || row.intent || row.replacement)
            value = {...row, pendingVault: row.base?.vault};
        else if ('pendingVault' in row) {
            const {pendingVault, ...rest} = row;
            value = rest;
        }
    }
    kv.put(value, key);
}

/** Each callback runs inside the get success event of one strict read/write
 * transaction. There is no await between reading the old row and replacing it.
 * The returned promise publishes the result only on transaction completion. */
export class ClientDatabase {
    private readonly connection: Promise<IDBDatabase>;

    constructor(name: string, factory: IDBFactory = indexedDB) {
        this.connection = new Promise((resolve, reject) => {
            const request = factory.open(name, 2);
            request.onupgradeneeded = event => {
                const kv = event.oldVersion ? request.transaction!.objectStore('kv') : request.result.createObjectStore('kv');
                for (const field of claimFields) kv.createIndex(field, ['base.vault', field]);
                kv.createIndex('pendingVault', 'pendingVault');
            };
            request.onerror = () => reject(request.error ?? Error("Local database open failed"));
            request.onsuccess = () => {
                const db = request.result;
                db.onversionchange = () => db.close();
                resolve(db);
            };
        });
    }

    async update<T, R>(key: string, change: (old: T | undefined) => {
        put?: T; remove?: true; result: R
    }): Promise<R> {
        const db = await this.connection;
        return new Promise((resolve, reject) => {
            const tx = db.transaction('kv', 'readwrite', {durability: 'strict'});
            const kv = tx.objectStore('kv');
            let result: R, failure: unknown;
            tx.onabort = () => reject(abortError(tx, failure));
            tx.oncomplete = () => resolve(result);
            const request = readRow<T>(kv,key);
            request.onsuccess = () => {
                try {
                    const next = change(request.result);
                    result = next.result;
                    if (next.remove) kv.delete(key);
                    else if ('put' in next) putRow(kv, key, next.put);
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
            const tx=db.transaction('kv','readwrite',{durability:'strict'}),kv=tx.objectStore('kv');
            const request=readRow<T>(kv,key);
            let removed=false,failure:unknown;
            request.onsuccess=()=>{
                try{
                    if(!allowed(request.result))return;
                    for(const k of related)kv.delete(k);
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

    async uniquePathKey(vault: string, path: string): Promise<string | undefined> {
        const db = await this.connection;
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

    async pendingItemKeys(vault: string, limit: number): Promise<string[]> {
        const db = await this.connection;
        return new Promise((resolve, reject) => {
            const tx = db.transaction('kv');
            const read = tx.objectStore('kv').index('pendingVault').getAllKeys(vault, limit);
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
            const tx = db.transaction('kv', 'readwrite', {durability: 'strict'}), kv = tx.objectStore('kv');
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
                    // A throw here or in put() precedes any write for this key.
                    try {
                        const next = joined.change(request.result);
                        if (next.remove) kv.delete(joined.key);
                        else if ('put' in next) putRow(kv, joined.key, next.put);
                        settle.push(() => joined.resolve(next.result));
                    } catch (error) { settle.push(() => joined.reject(error)); }
                };
            };
            tx.onabort = () => reject(abortError(tx));
            tx.oncomplete = () => { for (const done of settle) done(); resolve(); };
            for (const joined of group) read(joined);
        });
    }

    async close() { (await this.connection).close(); }
}
