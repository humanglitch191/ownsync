import {validVaultPath} from '../engine/client/seal';
import {replayRecords,returnDevice} from './returnDevice';
import {recoverySaves} from './recoverySaves';
import type {ClientDatabase} from '../engine/client/database';
import * as P from '../../../protocol/ownsync';
import type {VaultKeys} from '../keys';
import type {ItemSeal} from '../engine/client/seal';
import {driveMove,moveJournal,MoveHttpError,type MoveStatus,type Position} from './move';
import {canUseImplicitFileCursor,MoveCuts,moveSnapshot,type CutRecord} from './moveSource';
import {frozenReads,type FrozenDelta} from './frozen';
import {openDevice} from './store';
import {captureLegacy,writeReturningBackup,writeLegacyBackup,type LegacyBackupSource} from './backup';
import {writeBackup,openBackup,type BackupFile,type BackupDestination,type BackupDirectory} from './writer';
import {noteHash} from './noteHash';
import {readIndex,noteText} from './yState';
import {openSnapshot} from './snapshotReader';
import {verifyAttachment} from './attachment';
import {isRecord,type Row} from './legacyTypes';
import {recentlyDeleted} from './export';

export interface MoveHost {
    // Supply the existing membership read when the move predates the current membership head.
    membershipRecord?(number:number):Promise<Uint8Array>;
    host:string; keys:VaultKeys; codec:ItemSeal; db:ClientDatabase; destination:BackupDestination;
    directory(location:string):BackupDirectory;
    source(status:Pick<MoveStatus,'hasBackedHistory'>,chunk?: (name:Uint8Array)=>Promise<Uint8Array|undefined>):LegacyBackupSource;
    post(url:string,body:Uint8Array):Promise<{status:number;bytes:Uint8Array}>;
    vaultId:string; factory:IDBFactory;
}
export function moveEndpoint(host:string,keys:VaultKeys,post:MoveHost['post']) {
    const url=new URL('/vault/'+P.hex(keys.vaultId)+'/move',host).href;
    async function read(body:string){
        const r=await post(url,P.concat(await keys.token(),new TextEncoder().encode(body)));
        if(r.status!==200){
            let message='Move request failed ('+r.status+').';
            try{
                const error:unknown=JSON.parse(new TextDecoder().decode(r.bytes));
                if(isRecord(error) && typeof error.error==='string')message=error.error;
            }catch{
                // Keep the status-based message when the response is not JSON.
            }
            throw new MoveHttpError(r.status,message);
        }
        return r.bytes;
    }
    const json=async(body:string):Promise<unknown>=>JSON.parse(new TextDecoder().decode(await read(body)));
    // Status and command replies are produced by the Worker's move endpoint.
    // Command replies carry the move fields used by driveMove, while status adds the live positions.
    return {send:async(body:string)=>await json(body) as MoveStatus,
        list:async(generation:number,after:string):Promise<string[]>=>{
            const keys=await json(JSON.stringify({op:'keys',generation,after}));
            if(!Array.isArray(keys) || !keys.every((key:unknown):key is string=>typeof key==='string'))throw Error('Invalid move record list.');
            return keys;
        },
        read:(generation:number,op:'cut'|'part',id:string)=>read(JSON.stringify({op,generation,id})),
        done:async(generation:number,id:string,proof:string)=>{await json(JSON.stringify({op:'done',generation,id,proof}))}};
}
const utf8=new TextEncoder();
type Backup=Awaited<ReturnType<typeof openBackup>>;
function requireBody(source:LegacyBackupSource,row:Row){
    if(validVaultPath(row.path) && source.phone && row.bytes.n>(source.snapshotJsonLimit??Infinity) && (row.deleted===null || recentlyDeleted(row.deleted,Date.now()).remaining>0))
        throw Error(row.path+' is too large for this phone to move. Move this vault on a computer first, then open it here.');
}
async function* deltaFiles(source:LegacyBackupSource,delta:FrozenDelta,original:Backup):AsyncGenerator<BackupFile>{
    // Immutable attachments and snapshots are already present in the reopened full backup.
    // Compare their metadata before requesting an envelope a second time.
    for(const row of delta.rows.values())if('bytes' in row)requireBody(source,row);
    const known=new Map<string,string>();
    for(const row of original.files){
        if(!/^attachments\/[^/]+\.json$/.test(row.path))continue;
        const ref:unknown=JSON.parse(new TextDecoder().decode(await original.read(row.path)));
        if(!isRecord(ref))throw Error('Invalid attachment metadata in the verified backup.');
        if(!ref.status)known.set(JSON.stringify([ref.h,ref.n,ref.c,ref.s,ref.s?ref.u:'']),row.path.replace(/\.json$/,'.bin'));
    }
    const cached:LegacyBackupSource={...source,attachment:ref=>{
        if(ref.n>(source.snapshotJsonLimit??Infinity))return Promise.resolve(undefined);
        const path=known.get(JSON.stringify([ref.h,ref.n,ref.c,ref.s,ref.s?ref.u:'']));
        return path?original.read(path):source.attachment(ref);
    },snapshotParts:async(id,entry)=>{
        const names=entry.parts.map((_,i)=>'snapshots/'+id+'/parts/'+i);
        if(names.every((path,i)=>original.inventory.snapshots?.get(path)===entry.parts[i]))return Promise.all(names.map(path=>original.read(path)));
        return source.snapshotParts(id,entry);
    }};
    // The full backup already contains the device's files and editor buffers. During
    // the freeze only Worker history, references and accepted changes need another pass.
    const remote={...cached,files:{...cached.files,list:async()=>[],stat:async()=>undefined},
        editors:()=>[],async *privateFiles(){},historyId:undefined};
    async function* changed(file:BackupFile){
        const old=original.inventory[file.source]?.get(file.source+'/'+file.path);
        const hash=P.hex(await P.sha256(file.bytes));

        if(hash!==old)yield file;
    }
    for await(const file of captureLegacy(remote))if(file.worker)yield* changed(file);
    for(const [id,state] of delta.states){
        yield {worker:true,source:'queues',path:'frozen/'+id,bytes:state};
        if(id!=='index')yield {worker:true,source:'copies',path:'frozen/'+id+'.md',bytes:utf8.encode(noteText(state))};
    }
    for(const [id,row] of delta.rows){
        yield {worker:true,source:'names',path:'frozen/'+id+'.json',bytes:utf8.encode(JSON.stringify(row))};
        if('bytes' in row && validVaultPath(row.path)){
            const bytes=await cached.attachment(row.bytes);
            if(bytes && !await verifyAttachment(row.bytes,bytes,source.naming) || !bytes && row.deleted===null && row.bytes.n<=(source.snapshotJsonLimit??Infinity))throw Error('Incomplete frozen attachment '+row.path);
            if(bytes)yield {worker:true,source:'attachments',path:'frozen/'+id+'.bin',bytes};
        }
    }
    const index=delta.states.get('index');
    if(index)for(const [id,entry] of readIndex(index,[]).snapshots){
        const parts=await cached.snapshotParts(id,entry), snapshot=await openSnapshot(id,entry,parts,source.naming.vault,epoch=>source.keyFor(epoch),source.snapshotJsonLimit);
        if(entry.parts.every((hash,i)=>original.inventory.snapshots?.get('snapshots/'+id+'/parts/'+i)===hash))continue;
        for(const [i,bytes] of parts.entries())yield {worker:true,source:'snapshots',path:'frozen/'+id+'/parts/'+i,bytes};
        yield {worker:true,source:'snapshots',path:'frozen/'+id+'/snapshot.json',bytes:utf8.encode(JSON.stringify({...entry,attachments:snapshot.attachments}))};
        for(const note of snapshot.notes)if(validVaultPath(note.path))yield {worker:true,source:'snapshots',path:'frozen/'+id+'/files/'+note.path,bytes:utf8.encode(note.text)};
        for(const a of snapshot.attachments){
            if(!validVaultPath(a.path))continue;
            const bytes=await cached.attachment(a.ref);
            if(bytes){
                if(!await verifyAttachment({...a.ref,u:a.ref.u??a.ref.h},bytes,source.naming))throw Error('Invalid snapshot attachment.');
                yield {worker:true,source:'attachments',path:'frozen/'+id+'/'+a.id+'.bin',bytes};
            }
        }
    }
}
export async function moveVault(host:MoveHost) {
    const api=moveEndpoint(host.host,host.keys,(url,body)=>host.post(url,body)), journal=await moveJournal(host.factory,host.vaultId);
    let reader:Awaited<ReturnType<typeof frozenReads>>|undefined;
    let frozen:{delta:FrozenDelta;start:Position}|undefined;
    let opened:Backup|undefined;
    const destination=async(s:Pick<MoveStatus,'generation'>,delta=false)=>{
        const key=P.hex(await P.sha256(utf8.encode(JSON.stringify([P.hex(host.keys.vaultId),P.hex(host.keys.me.id),s.generation]))));
        return await host.destination.forMove?.(key,delta)??host.destination;
    };
    try{
        return await driveMove({send:api.send,journal,keys:host.keys,
            unlisted:async status=>{
                // This entry is for a released device. The owner may have marked it
                // gone while offline. Secure its private evidence even after reclamation.
                const source=host.source(status),result=await writeReturningBackup(source,await destination(status));
                if(result.state!=='verified')throw Error(result.reason);
                const keys=host.keys;
                if(keys.state.removed || keys.state.fork)throw Error('Device membership changed. Your backup is available at '+result.location);
                const submit=recoverySaves(host.db,host.codec,keys.epoch,keys,status.generation);
                await replayRecords(source,new Map(),submit,false);
            },
            returning:async status=>{
                const keys=host.keys,number=status.cut!.membership-1,head=keys.state.head;
                if(!head || head.number<number || keys.state.removed || keys.state.fork)throw Error('Verify device membership before returning.');
                let roster=head.members,epoch=head.epoch;
                if(head.number!==number){
                    const blob=await host.membershipRecord?.(number);
                    if(!blob)throw Error('Open the verified membership record for this move.');
                    const record=P.unpackStored(blob).record;
                    if(P.hex(await P.recordHash(record))!==keys.state.seen[number])throw Error('Move membership record does not match this device.');
                    const cut=await P.decodeRecord(record,keys.vaultId,keys.keyFor);
                    roster=cut.members;epoch=cut.epoch;
                }
                const submit=recoverySaves(host.db,host.codec,epoch,keys,status.generation);
                await returnDevice({...api,keys,epoch,roster,status:async()=>status,
                    source:host.source(status),destination:await destination(status),submit});
            },
            installed:async j=>{
                const records=new Map<string,CutRecord>();
                for(const [item,entry] of Object.entries(j.nextIndex)){
                    if(!entry.record)throw Error('Missing final cut in the move journal.');
                    records.set(item,entry.record);
                }
                const claim:unknown=JSON.parse(j.claim);
                if(!isRecord(claim) || typeof claim.epoch!=='number')throw Error('Invalid epoch in the move journal.');
                const epoch=claim.epoch;
                const submit=recoverySaves(host.db,host.codec,epoch,host.keys,j.generation);
                await replayRecords(host.source({hasBackedHistory:false}),records,submit);
            },
            backup:async s=>{
                const source=host.source(s);
                if(source.phone){
                    const db=await openDevice(source.factory,source.vaultId);
                    try{for(const id of (await db.catalog()).attachmentIds){
                        const {row}=await db.attachment(id);
                        if(row)requireBody(source,row);
                    }}finally{db.close()}
                }
                return writeLegacyBackup(source,await destination({generation:s.generation+1}));
            },
            snapshot:async(s,location)=>{
                const isFrozen=s.phase==='frozen', expected=s.cut??s;
                const codec=new MoveCuts(host.keys,s.generation+(s.phase==='idle'?1:0),host.keys.epoch);
                const backup=opened??=await openBackup(host.directory(location));
                if(isFrozen && !reader){
                    const now=await api.send(JSON.stringify({op:'status'}));
                    if(!now.cut || now.generation!==s.generation || now.phase!=='frozen')throw Error('Move is no longer frozen.');
                    s=now;reader=await frozenReads(host.host,host.keys);
                    const db=await openDevice(host.factory,host.vaultId);
                    try{
                        const c=await db.catalog();
                        const implicitFiles=now.cut.files===0 && canUseImplicitFileCursor(c,expected.files);
                        const files=c.table===undefined && implicitFiles?0:c.table?.cursor;
                        if(!c.stream || files===undefined)throw Error('Missing stream positions.');
                        const start={docs:c.stream.cursor,files,membership:expected.membership};
                        // A still-running released client may have advanced during staging.
                        // The delta backup starts at the cursors in the original verified backup.
                        const queuePath=async(key:string)=>'queues/'+await noteHash(key)+'.json';
                        const readQueue=async(key:string,path?:string)=>{
                            const row:unknown=JSON.parse(new TextDecoder().decode(await backup.read(path??await queuePath(key))));
                            if(!isRecord(row) || row.key!==key)throw Error('Invalid stream position in the verified backup.');
                            return row.value;
                        };
                        const cursor=async(key:string)=>{
                            const path=await queuePath(key);
                            if(key==='table/meta' && implicitFiles && files===0 && backup.scope==='full' && !backup.files.some(row=>row.path===path)){
                                const [migrated,noteMeta]=await Promise.all([readQueue('table/migrated'),readQueue('table/note-meta')]);
                                if(canUseImplicitFileCursor({migrated,noteMeta},expected.files))return 0;
                            }
                            const value=await readQueue(key,path);
                            if(!isRecord(value) || typeof value.cursor!=='number' || !Number.isSafeInteger(value.cursor) || value.cursor<0)
                                throw Error('Invalid stream position in the verified backup.');
                            return value.cursor;
                        };
                        const from={docs:await cursor('meta'),files:await cursor('table/meta'),membership:start.membership};
                        frozen={start,delta:await reader.delta(from,expected,db)};
                    }finally{db.close()}
                    const delta=deltaFiles(host.source(s,reader.chunk),frozen.delta,backup);
                    try{
                        const first=await delta.next();
                        if(!first.done){
                            const result=await writeBackup(async function*(remote){
                                if(remote){yield first.value;yield* delta}
                            },await destination(s,true));
                            if(result.state!=='verified')throw Error(result.reason);
                        }
                    }finally{await delta.return(undefined)}
                }
                const source=host.source(s,reader?.chunk);
                const attachment=async (row:Row)=>{
                    requireBody(source,row);
                    const ref=row.bytes,key=await noteHash(JSON.stringify([ref.h,ref.n,ref.c,ref.s,ref.s===1?ref.u:undefined]));
                    const path='attachments/'+key+'.bin';
                    return backup.inventory.attachments?.has(path)?backup.read(path):source.attachment(ref);
                };
                return moveSnapshot(source,host.keys,host.codec,codec,expected,attachment,isFrozen?frozen:undefined);
            }});
    }finally{reader?.close()}
}
