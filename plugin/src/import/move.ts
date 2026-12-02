import type {CutRecord} from './moveSource';
import * as P from '../../../protocol/ownsync';
import {MAX_ENVELOPE, MAX_MARK} from '../../../server/src/wire';
import type {VaultKeys} from '../keys';
import type {BackupResult} from './writer';

const utf8 = new TextEncoder();
const digest = async (body:string) => P.hex(await P.sha256(utf8.encode(body)));
export const base64 = (bytes:Uint8Array) => btoa(Array.from(bytes, c=>String.fromCharCode(c)).join(''));
export const unbase64 = (s:string) => Uint8Array.from(atob(s), c=>c.charCodeAt(0));
export interface Position { docs:number; files:number; membership:number }
interface Member { id:string; grant:string }
export interface MoveStatus extends Position {
    generation:number; phase:'idle'|'stage'|'frozen'|'waiting'|'cancelled'|'finished'; engine:boolean;
    batch:number; tip:string; mine:boolean; cut?:Position; waiting:Member[]; hasBackedHistory:boolean;
}
type Piece = {id:string;sealed:string};
type Head = {item:string;inc:string;seq:number;op:string;path:string;deleted:boolean;sealed:string;chunks:string[];cut:string;
    deletedAt?:number;recent?:{at:number;op:string;path:string;sealed:string;chunks:string[]};parts?:string[]};
export type Stage = {notes?:Head[]; pieces?:Piece[]; parts?:Piece[]; remove?:string[]};
export interface Snapshot {
    position:Position;
    // The fingerprint includes placement and complete Yjs state.
    items: Map<string,{path?:string;fingerprint:string; seal(seq:number,inc:string):Promise<Stage & {record?:CutRecord}>}>;
}
type Index = Record<string,{fingerprint:string;seq:number;inc:string;record?:CutRecord}>;
export interface MoveJournal {
    generation:number; holder:string; batch:number; tip:string; position:Position;
    backup:string; index:Index; nextIndex:Index; stages:string[]; claim:string;
}
interface JournalStore {
    load():Promise<MoveJournal|undefined>;
    save(journal:MoveJournal):Promise<void>;
    clear():Promise<void>;
}
export interface MovePort {
    // Transport preserves the UTF-8 command bytes, including on retry.
    send(body:string):Promise<MoveStatus>;
    journal:JournalStore;
    keys:VaultKeys;
    installed?(journal:MoveJournal):Promise<void>;
    returning?(status:MoveStatus):Promise<void>;
    unlisted?(status:MoveStatus):Promise<void>;
    backup(status:MoveStatus):Promise<BackupResult>;
    // clean:true attests complete coverage through these positions in both streams
    // and a verified backup and membership. Local edits can still be pending.
    snapshot(status:MoveStatus,backup:string):Promise<Snapshot>;
}
const position = (s:Position):Position => ({docs:s.docs,files:s.files,membership:s.membership});
const equal = (a:Position,b:Position) => a.docs===b.docs && a.files===b.files && a.membership===b.membership;
function binding(generation:number) { return P.sha256(utf8.encode(JSON.stringify(['ownsync/move/grant',generation]))) }
async function members(keys:VaultKeys,generation:number,pos:Position) {
    const {head,pending,removed,fork}=keys.state;
    if (!head || pending || removed || fork || head.number+1!==pos.membership || head.epoch!==keys.epoch ||
        !head.members.some(m=>P.hex(m.id)===P.hex(keys.me.id))) throw Error('Verify membership before moving this vault.');
    const result=[];
    for (const recipient of head.members) {
        if (P.hex(recipient.id)===P.hex(keys.me.id)) continue;
        const secret=P.randomBytes(32);
        const grant=await P.wrapVmk({vaultId:keys.vaultId,epoch:keys.epoch,sender:keys.me,recipient,
            vmk:secret,recordHash:await binding(generation)});
        result.push({id:P.hex(recipient.id),proof:await digest(P.hex(secret)),grant:base64(P.concat(keys.me.id,grant))});
    }
    return result;
}
export async function memberProof(keys:VaultKeys,generation:number,epoch:number,grant:string, roster:readonly P.Party[]) {
    const bytes=unbase64(grant), sender=roster.find(m=>P.hex(m.id)===P.hex(bytes.subarray(0,16)));
    if (!sender) throw Error('Unknown move claimant.');
    return P.hex(await P.unwrapVmk({vaultId:keys.vaultId,epoch,sender,recipient:keys.me,wrapped:bytes.subarray(16),recordHash:await binding(generation)}));
}
const cancel='Move in progress. To resume sync before the move finishes, ask the owner to cancel.';
export const moveExplanation="Ownsync will verify a backup before moving this vault. Your files stay in place. Don’t add or remove a device while the move is being prepared.";
export function waitingFor(status:MoveStatus,name:(id:string)=>string) {
    return status.waiting.map(m=>name(m.id));
}
async function plan(j:MoveJournal, snapshot:Snapshot) {
    const next:Index={}, batches:string[]=[];
    let seq=Object.values(j.index).reduce((m,r)=>Math.max(m,r.seq),0);
    let batch:Stage={}, count=0, size=0;
    const flush=()=>{if(count)batches.push(JSON.stringify(batch));batch={};count=0;size=0};
    function add<K extends keyof Stage>(key:K,value:NonNullable<Stage[K]>[number]) {
        const length=utf8.encode(JSON.stringify(value)).length+1;
        // Reserve exactly the enclosing request with its largest possible batch and full parent digest.
        const header=JSON.stringify({op:'stage',generation:j.generation,holder:j.holder,batch:Number.MAX_SAFE_INTEGER,
            parent:'0'.repeat(64),remove:[],pieces:[],parts:[],notes:[]}).length;
        if(count===MAX_MARK || header+size+length>MAX_ENVELOPE)flush();
        if(header+length>MAX_ENVELOPE)throw Error('A move record exceeds the Worker request size.');
        const entries:unknown[]=batch[key]??(batch[key]=[]);entries.push(value);size+=length;count++;
    }
    const occupants=new Map([...snapshot.items].map(([id,item])=>[item.path,id]));
    for(const [id,old] of Object.entries(j.index)){
        const previous=old.record?.row,other=previous?.deleted===null?occupants.get(previous.path):undefined;
        if(!snapshot.items.has(id) || other && other!==id)add('remove',id);
    }
    flush(); // Free old placements before a rename or path swap takes either path.
    for(const [id,source] of snapshot.items) {
        if(!/^[0-9a-f]{32}$/.test(id))throw Error('Invalid legacy identity.');
        const old=j.index[id];
        const row:Index[string]=next[id]={...old,fingerprint:source.fingerprint,seq:old?.seq??++seq,inc:old?.inc??P.hex(P.randomBytes(16))};
        if(old?.fingerprint===source.fingerprint)continue;
        const staged=await source.seal(row.seq,row.inc);
        if(staged.notes?.length!==1 || staged.notes[0]?.item!==id)throw Error('Missing staged item.');
        if(staged.record)row.record=staged.record;
        for(const piece of staged.pieces??[])add('pieces',piece);
        for(const part of staged.parts??[])add('parts',part);
        add('notes',staged.notes[0]);
    }
    flush();j.nextIndex=next;j.stages=await commands(j,batches);j.position=snapshot.position;
}
async function commands(j:MoveJournal,payloads:string[]) {
    let parent=j.tip,batch=j.batch;
    const bodies=[];
    for(const payload of payloads){
        const {op:_op,generation:_gen,holder:_holder,batch:_batch,parent:_parent,...stage}=JSON.parse(payload);
        const body=JSON.stringify({op:'stage',generation:j.generation,holder:j.holder,batch:batch++,parent,...stage});
        bodies.push(body);parent=await digest(body);
    }
    return bodies;
}
export async function driveMove(port:MovePort):Promise<string> {
    let j=await port.journal.load();
    const status=()=>port.send(JSON.stringify({op:'status',holder:j?.holder}));
    let s=await status();
    async function published(state:MoveStatus){
        // A journal saved before claim can name the winner's generation even
        // when a different member won. Only the claimant is absent from the roster.
        if(state.waiting.some(m=>m.id===P.hex(port.keys.me.id))){
            if(!port.returning)throw Error('Recover this device before starting sync.');
            await port.returning(state);
        }else if(j){
            if(j.generation!==state.generation || j.batch!==state.batch || j.tip!==state.tip || j.stages.length)
                throw Error('Published move does not match this device’s journal.');
            await port.installed?.(j);
        }else await port.unlisted?.(state);
        if(j)await port.journal.clear();
        return 'Vault moved.';
    }
    if(s.engine)return published(s);
    if(s.phase==='cancelled') {
        while((await port.send(JSON.stringify({op:'reclaim',generation:s.generation})) as MoveStatus & {more?:boolean}).more){}
        await port.journal.clear();return 'Move cancelled. Your vault can sync again.';
    }
    if(s.phase==='idle' && j && j.generation!==s.generation+1){await port.journal.clear();return 'Move cancelled.'}
    if(!j){
        if(s.phase!=='idle')return cancel;
        const backup=await port.backup(s);
        if(backup.state!=='verified')throw Error(backup.reason);
        const snap=await port.snapshot(s,backup.location);
        if(!equal(snap.position,s))throw Error('Start from a device that has caught up.');
        const holder=P.hex(P.randomBytes(32)),generation=s.generation+1;
        const claim=JSON.stringify({op:'claim',generation:s.generation,holder,...snap.position,epoch:port.keys.epoch,
            clean:true,members:await members(port.keys,generation,snap.position)});
        j={backup:backup.location,generation,holder,batch:0,tip:'',index:{},nextIndex:{},position:snap.position,stages:[],claim};
        await plan(j,snap);await port.journal.save(j);
    }
    const journal=j;
    try {
        if(s.phase==='idle'){
            // A crash can leave the exact claim on disk before its first send.
            const now=await port.snapshot(s,j.backup);
            if(!equal(now.position,j.position) || !equal(s,j.position) || !sameInventory(now,j.nextIndex)) {
                await port.journal.clear();return 'The vault changed. Prepare the backup again.';
            }
            s=await port.send(j.claim);
        }
        if(!s.mine || s.generation!==j.generation)return cancel;
        const command=()=>({generation:journal.generation,holder:journal.holder,batch:journal.batch,parent:journal.tip});
        async function stage() {
            while(journal.stages.length) {
                const body=journal.stages[0]!;
                // These are the exact bytes committed before the first send.
                const tip=await digest(body);
                if(s.batch===journal.batch && s.tip===journal.tip)s=await port.send(body);
                if(s.batch!==journal.batch+1 || s.tip!==tip)throw Error(cancel);
                journal.batch=s.batch;journal.tip=tip;journal.stages.shift();
                await port.journal.save(journal);
            }
            journal.index=journal.nextIndex;
        }
        if(s.phase==='stage' && s.batch===j.batch+1 && s.tip===j.tip) {
            // The Worker released a freeze on a reserve refusal. Rebase unsent exact requests at its new checkpoint.
            j.batch=s.batch;j.stages=await commands(j,j.stages);await port.journal.save(j);
        }
        await stage();
        if(s.batch!==j.batch || s.tip!==j.tip)throw Error(cancel);
        if(s.phase==='stage')s=await port.send(JSON.stringify({op:'freeze',...command(),...j.position}));
        if(s.phase!=='frozen' || !s.cut || s.cut.membership!==j.position.membership)throw Error(cancel);
        const frozen=await port.snapshot(s,j.backup);
        if(!equal(frozen.position,s.cut))throw Error('The final changes have not reached this device.');
        await plan(j,frozen);await port.journal.save(j);await stage();
        const final=await port.snapshot(s,j.backup);
        if(!equal(final.position,frozen.position) || !sameInventory(final,j.index))throw Error('The vault changed before publication.');
        const published=await port.send(JSON.stringify({op:'publish',...command(),...final.position,clean:true,count:final.items.size}));
        if(published.phase!=='waiting' || published.generation!==j.generation)throw Error('Confirm the move status.');
        await port.installed?.(j);await port.journal.clear();return 'Vault moved.';
    }catch(error){
        const current=await status();
        if(current.engine)return published(current);
        if(!current.engine && current.phase!=='idle' && (!current.mine || current.membership!==j.position.membership))return cancel;
        if(error instanceof Error && error.message==='daily reserve')return 'Waiting for tomorrow’s allowance. Resume after midnight UTC.';
        throw error;
    }
}
function sameInventory(s:Snapshot,index:Index) {
    return s.items.size===Object.keys(index).length && [...s.items].every(([id,v])=>v.fingerprint===index[id]?.fingerprint);
}
export async function moveJournal(factory:IDBFactory,vaultId:string):Promise<JournalStore> {
    const db=await new Promise<IDBDatabase>((resolve,reject)=>{
        const open=factory.open('ownsync-move:'+vaultId);
        open.onupgradeneeded=()=>open.result.createObjectStore('journal');
        open.onsuccess=()=>resolve(open.result);open.onerror=()=>reject(open.error);
    });
    function transaction<T>(mode:IDBTransactionMode,run:(store:IDBObjectStore)=>IDBRequest<T>):Promise<T>{
        return new Promise((resolve,reject)=>{
            const tx=db.transaction('journal',mode,{durability:'strict'}),request=run(tx.objectStore('journal'));
            tx.oncomplete=()=>resolve(request.result);tx.onabort=()=>reject(tx.error??Error('Move journal write failed.'));
        });
    }
    return {load:()=>transaction('readonly',s=>s.get(vaultId)),save:async j=>{await transaction('readwrite',s=>s.put(j,vaultId))},
        clear:async()=>{await transaction('readwrite',s=>s.delete(vaultId))}};
}

// Called from an existing foreground sync or dashboard action.
export async function releaseMove(s:MoveStatus,send:(body:string)=>Promise<{phase?:string;more?:boolean;reclaimAt?:number}>) {
    if(s.phase!=='waiting' || s.waiting.length)return;
    for(;;){
        const r=await send(JSON.stringify({op:'reclaim',generation:s.generation}));
        if(!r.more)return r;
    }
}
