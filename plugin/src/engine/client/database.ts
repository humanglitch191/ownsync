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

/** Each callback runs inside the get success event of one strict read/write
 * transaction. There is no await between reading the old row and replacing it.
 * The returned promise publishes the result only on transaction completion. */
export class ClientDatabase {
    private readonly connection: Promise<IDBDatabase>;

    constructor(name: string, factory: IDBFactory = indexedDB) {
        this.connection = new Promise((resolve, reject) => {
            const request = factory.open(name, 1);
            request.onupgradeneeded = () => request.result.createObjectStore('kv');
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
                    else if ('put' in next) kv.put(next.put, key);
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

    async keys(prefix: string): Promise<string[]> {
        const db = await this.connection;
        return new Promise((resolve, reject) => {
            const tx = db.transaction('kv');
            const keys = tx.objectStore('kv').getAllKeys(IDBKeyRange.bound(prefix, prefix + '\uffff'));
            tx.onabort = () => reject(abortError(tx));
            tx.oncomplete = () => resolve(keys.result.map(String));
        });
    }

    async close() { (await this.connection).close(); }
}
