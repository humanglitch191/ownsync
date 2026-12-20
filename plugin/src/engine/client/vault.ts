import {LIVE_MS,PRESENCE_MS,PRESENCE_RENEW_MS} from "../../core/liveTiming";
import {snapshotPages,snapshotPageCapacity,SNAPSHOT_PAGE_REFS} from "../../../../server/src/itemsCodec";
import type {Head,ItemClientFrame,ItemServerFrame,VersionKey} from "../../../../server/src/itemsCodec";
import type {VaultKeys} from "../../keys";
import type {Status} from "./connection";
import {FlushClock,MismatchedHeader,resolveRange,storedPath,type Adapter,type MergeStrategy,type Sample,type State} from "../item.ts";
import {EngineConnection,type ConnectionSink,type DeviceReport} from "./connection";
import {InventorySocket} from "./inventorySocket.ts";
import {MissingOpening,readInventory} from "./inventory";
import type {openHeadList} from "./headList";
import {ClientDatabase} from "./database.ts";
import {upgradePath} from "./upgrade.ts";
import {LocalItem,type NoteResidency} from "./localItem.ts";
import {conflictName} from "../../core/places";
import {ItemSeal,openedLink,OpenBudget,TooLarge,InvalidPath,checkPath,checkNames,type OpenSnapshot,type Attachment,type Opened,type Value} from "./seal.ts";

class UnavailableVersion extends Error {}
class ChunkStoreFailure extends Error {}
function chunkStore<T>(request:Promise<T>):Promise<T> {
    return request.catch(cause=>{throw new ChunkStoreFailure("Local chunk store failed: "+String(cause))});
}
type Local = LocalItem<Opened,Value>;
type Request = Exclude<ItemClientFrame,{t:"since"}>;
type Frame = Exclude<ItemServerFrame,{t:"more"|"done"}>;
type Snapshot = Extract<Frame,{t:"snapshot"}>;
type VersionInfo = Extract<Frame,{t:"versionInfo"}>;
type Reply = {accept:(f:Frame)=>void; reject:(e:Error)=>void};
// A delivery that failed to apply: the sealed wire head plus the honest-cycle count.
// failures=-1 marks a delivery already quarantined and noticed; it never re-notifies.
type Quarantined = { head: Head; failures: number; lastGeneration: number };
export interface VaultAdapter {
    // Return a host view belonging to this item, independent of any other item's path claim.
    // `shared` marks one of several settled notes opening together at startup, whose file
    // reads may share a budget delivery.
    // An unavailable observation rejects and is retried. Empty text is an actual observation.
    publishInventory?(prefix:string,signal:AbortSignal):Promise<void>;
    accept?(head:Opened):void;
    pathExists?(path:string):Promise<boolean>;
    upgradePathAbsent?(path:string):Promise<boolean>;
    ownsPath?(path:string,item:string,incarnation:string):boolean;
    startupEdit?(path:string,base:string,disk:string):boolean;
    // Whether a settled note's path is free and its file, as last indexed, is no larger than this text.
    settledFile?(path:string,text:string):boolean;
    committed?(item:string,error?:unknown):void;
    presented?(item:string,local:Local):Promise<void>;
    readAttachment?(ref:Attachment):Promise<Uint8Array|undefined>;
    attach(h: Opened, readAttachment:(ref:Attachment)=>Promise<Uint8Array>, stored?:State<Opened,Value>, owner?:symbol, shared?:boolean): Promise<{disk:Value | undefined; adapter:Adapter<Opened,Value>; merge:MergeStrategy<Value>; path?:string|null; residency?:NoteResidency<Opened,Value>; join?:()=>Value|undefined; bind?:()=>void; unbind?:()=>void}>;
    status(value:Status):void;
    problem(item:string|undefined, error:unknown):void;
    presenceDetails?(item:string):{name:string;position?:unknown};
    relay?(item:string,value:unknown,delivery:{session:string;order:number;expires:number;presenceExpires:number}):void;
    itemStatus?(item:string,state:"too large for this device"|"missing on this device"|"ready"):void;
    // The Worker's own release as its latest names reply reported it, when the host knows it.
    workerVersion?(): string | undefined;
}
type PresentPeer={expires:number;liveUntil:number};
type EditWake={at:number;id:number};
type EditSchedule={clock:FlushClock;wake?:EditWake;current?:()=>boolean};
// The first release whose Worker accepts client code 140, the paged versions request. Unknown or
// older Workers keep the legacy single-turn path so an early-updated plugin never kills its socket:
// an old Worker's dispatch rejects code 140 and closes the whole connection as a bad frame.
const PAGING_WORKER = "0.2.13";
const workerPages = (worker: string) => /^\d+\.\d+\.\d+$/.test(worker) && worker.localeCompare(PAGING_WORKER, undefined, { numeric: true }) >= 0;
const offset=(value:unknown):value is number=>Number.isSafeInteger(value) && (value as number)>=0;
function liveActivity(value:unknown,session:string){
    if(!value || typeof value!=="object")return false;
    const frame=value as Record<string,unknown>;
    const {baseRev,n,block}=frame;
    if(frame.session!==session || !offset(n) ||
        !(typeof baseRev==="string" ? baseRev.length>0 : Number.isSafeInteger(baseRev)))return false;
    if(block!==undefined && block!==null && !offset(block))return false;
    if(!("insert" in frame))return "block" in frame;
    const {from,to,insert}=frame;
    return offset(from) && offset(to) && from<=to && (insert===null || typeof insert==="string");
}
const fresh = () => crypto.randomUUID().replace(/-/g,"");
const equal = (a:Value,b:Value) => typeof a==="string" || typeof b==="string" ? a===b : a.hash===b.hash && a.size===b.size;
// Startup opens settled notes together, bounded by count and by the text they hold.
const OPEN_ROWS=32, SCAN_ROWS=128, OPEN_TEXT=1<<20;
/** The text of a live, accepted note with nothing pending or private, else undefined. Rows
 * come straight from disk: a malformed one must not throw here, and must match its key. */
function settledText(row:State<Opened,Value>|undefined,key:string,vault:string):string|undefined{
    try{
        const b=row!.base;
        if(key!=='item/'+JSON.stringify([b.vault,b.item,b.incarnation]) || b.vault!==vault || b.version!==1 ||
            b.kind!=='note' || b.deleted || !(b.rev>0) || typeof b.path!=='string' || typeof b.content!=='string')return;
        const s=row!;
        if(s.intent || s.placement || s.replacement || s.dirty || s.mine!==undefined || s.disk!==undefined ||
            s.pins.length || s.attempts?.length || s.notices?.length)return;
        return b.content;
    }catch{return}
}
/** How far startup has opened the stored rows, which it takes in key order. */
class StartupProgress {
    private through='';
    private ended=false;
    private waiting:(()=>void)[]=[];
    get running(){return !this.ended}
    advance(key:string){this.through=key;this.wake()}
    end(){this.ended=true;this.wake()}
    private wake(){for(const resume of this.waiting.splice(0))resume()}
    async past(key:string){while(!this.ended && this.through<key)await new Promise<void>(resume=>this.waiting.push(resume))}
}
const reason = (s:string) => {if(s!=="ok")throw Error("Worker refused: "+s)};
const itemPart = (id:string) => {
    if(!/^[a-f0-9]{32}$/.test(id))throw Error("Invalid item ID");
    return id;
};

function storedIdentity(key:string):{item:string;inc:string} {
    const parts: unknown = JSON.parse(key.slice(5));
    if (!Array.isArray(parts) || typeof parts[1]!=="string" || typeof parts[2]!=="string")
        throw Error("Invalid stored item key");
    return {item:parts[1],inc:parts[2]};
}

export class VaultClient {
    readonly connection:EngineConnection;
    readonly codec:ItemSeal;
    afterCatchUp?:()=>Promise<void>;
    private readonly link;
    private readonly prefix:string;
    // Sessions are keyed "item/incarnation": a second incarnation of one item id
    // is its own session, so a frame always routes to the head it names. Item-id
    // lookups resolve through `current`, the incarnation opened last.
    private sessions = new Map<string,Promise<Local>>();
    private current = new Map<string,string>();
    private tasks = new Map<string,Promise<void>>();
    private waiting = new Map<string,Reply>();
    private requests = new Map<string,Promise<unknown>>();
    // item -> the dispatched put and the composite session key that sent it,
    // transient until disconnect or an answer. A reply is answered by the session
    // that dispatched the put, even when a newer incarnation of the item opened since.
    private inflight = new Map<string,{op:string;key:string;delta?:boolean}>();
    private noRoom=new Set<string>();
    private failed = new Set<string>();
    private blocked = new Set<string>();
    private oversized=new Map<string,number>();
    // Negative size cache: items known to fit the current budget, so ordinary
    // items skip the oversize re-read until the budget generation changes.
    private fitItems=new Set<string>();
    private lastBudget=0;
    // The reconnect gate: every mutation path marks its item here, and after the
    // first full post-startup pass the sweep revisits only inbox rows and marked
    // items. flush() marks as well — Obsidian's host events mutate through
    // LocalItem methods (diskSaved/outsideSave/diskRemoved/retry) whose only
    // engine entry point is flush(), so without marking there a reconnect would
    // skip their persisted pending attempts.
    private touchedItems=new Set<string>();
    // A failed startup open leaves its durable rows eligible beyond the full pass.
    private unopenedItems=new Set<string>();
    private settledOnce=false;
    private mapping?:StartupProgress;
    private activeOpening?:Promise<string|undefined>;
    private generation=0;
    private status:Status="offline";
    private statusRevision=0;
    private readonly screen=fresh();
    private focused=new Set<string>();
    private focusRequest?:symbol;
    private peers=new Map<string,Map<string,PresentPeer>>();
    private readonly receiverStart=Date.now();
    private live=new Map<string,{order:number;expires:number}>();
    private relayOrder=0;
    private announced=new Map<string,number>();
    private recoveryAsked=new Map<string,number>();
    private presenceWake?:{at:number;id:number};
    private clocks=new Map<string,EditSchedule>();
    private cursorCeiling=Infinity;

    private list?:Awaited<ReturnType<typeof openHeadList>>;
    private waitingForList=false;
    private transportScope=new AbortController();
    constructor(private host:string, private keys:VaultKeys, private db:ClientDatabase, private adapter:VaultAdapter,
                private display:string, budget:OpenBudget, owner?:Uint8Array, pluginVersion="") {
        this.link={...openedLink(keys),canFetchDeletedVersion:true};
        this.prefix="vault/"+Array.from(keys.vaultId,b=>b.toString(16).padStart(2,"0")).join("")+"/";
        const piece=(r:Attachment,n:string)=>this.prefix+"received/"+r.hash+"/"+n;
        this.codec=new ItemSeal(keys,{
            received:{
                read:(r,n)=>chunkStore(db.update<Uint8Array,Uint8Array|undefined>(piece(r,n),x=>({result:x}))),
                write:(r,n,b)=>chunkStore(db.update(piece(r,n),()=>({put:b,result:undefined}))),
                remove:(r,n)=>chunkStore(db.update(piece(r,n),()=>({remove:true,result:undefined}))),
                file:r=>this.adapter.readAttachment?.(r)??Promise.resolve(undefined),
                fetch:n=>this.chunk(n),
                confirmed:(r,value)=>db.update(this.prefix+"confirmed/"+r.stage,old=>
                    value?{put:value,result:value}:{result:old as typeof value | {epoch:number;names:string[]}}),
                epoch:(r,epoch)=>chunkStore(db.update<number,number|undefined>(
                    this.prefix+"piece-key/"+r.hash+"/"+(r.chunks[0]??"empty"),
                    old=>epoch===undefined?{result:old}:{put:epoch,result:epoch}))
            },
            read:(n,stage)=>chunkStore(db.update<Uint8Array,Uint8Array|undefined>(this.prefix+"chunk/"+stage+"/"+n,x=>({result:x}))),
            write:(n,b,stage)=>chunkStore(db.update(this.prefix+"chunk/"+stage+"/"+n,()=>({put:b,result:undefined})))
        },budget,(epoch,head,slot,owner)=>this.permits(epoch,head,slot,owner));
        this.lastBudget=this.codec.allowance.bytes;
        const sink:ConnectionSink={
            cursor:async()=>{
                let seq=await db.update<number,number>(this.prefix+"cursor",v=>({result:v??0}));
                // Re-fetch queued heads as well: the previous delivery may have been damaged.
                for(const key of await db.keys(this.prefix+"in/")){
                    const [item,position]=key.slice((this.prefix+"in/").length).split("/");
                    const frame=await db.update<Head,Head|undefined>(key,v=>({result:v}));
                    if(!frame || await this.releaseNoticed(frame,key))continue;
                    if(!await this.sizePaused(item!))seq=Math.min(seq,Number(position)-1);
                }
                return seq;
            },
            checkpoint:async seq=>{
                const end=Math.min(seq,this.cursorCeiling);
                try{await db.update<number,void>(this.prefix+"cursor",v=>end>(v??0)?{put:end,result:undefined}:{result:undefined})}
                catch(e){this.adapter.problem(undefined,e)}
            },
            receive:f=>this.receive(f),
            defer:async(f,e)=>{
                if(f.t!=="item")throw e;
                // If there is no space even for its sealed frame, replay from before this sequence.
                this.cursorCeiling=Math.min(this.cursorCeiling,f.seq-1);
                this.adapter.problem(f.item,e);
            },
            status:s=>this.changeStatus(s),problem:e=>adapter.problem(undefined,e)
        };
        // The dashboard's device report: only armed with a version string, and gated on the Worker's own release.
        const report:DeviceReport|undefined=pluginVersion?{version:pluginVersion,worker:()=>this.adapter.workerVersion?.()}:undefined;
        this.connection=new EngineConnection(host,keys,sink,owner,report);
    }
    private permits(epoch:number,head:Head,slot:number,owner?:symbol){
        return this.codec.allowance.run(async()=>(await this.inventory(epoch)).permits(epoch,head,slot,slot===0?"live":"unresolved"),owner);
    }
    // The caller owns the open budget, which serializes reads and page eviction.
    private async inventory(epoch:number){
        this.codec.checkLive(epoch);
        if(this.list?.epoch===epoch)return this.list;
        const key=this.keys.keyFor(epoch);
        if(!key)throw Error("Missing current rotation key");
        this.codec.allowance.release(this);this.list=undefined;
        const list=await readInventory(this.db,this.prefix,this.keys.vaultId,key,epoch,this.codec.allowance,
            ()=>this.connection.verifiedOpening(epoch),
            read=>InventorySocket.use(this.host,this.keys,this.codec.allowance,read,this.transportScope.signal),
            size=>this.codec.allowance.cache(this,size,()=>{this.list=undefined}));
        this.codec.checkLive(epoch);
        this.list=list;
        this.waitForList(false);
        return list;
    }
    private waitForList(waiting:boolean){
        if(this.waitingForList===waiting)return;
        this.waitingForList=waiting;this.showStatus();
    }
    private showStatus(){
        this.adapter.status(this.status==="synced" && this.waitingForList ? "catching up" : this.status);
    }
    emptyAttachment(){return this.link.open(this.initial("0".repeat(32),"0".repeat(32),"attachment")) as Attachment}
    async settled(){while(this.tasks.size)await Promise.all(this.tasks.values())}
    connect(){this.connection.connect()}
    disconnect(){
        this.codec.clearNoteCheckpoints();
        for(const edit of this.clocks.values())this.cancelTick(edit);
        this.clearPresenceWake();this.recoveryAsked.clear();this.transportScope.abort();this.connection.disconnect();
    }
    private changeStatus(s:Status) {
        const previous=this.status;
        if(previous!==s)this.statusRevision++;
        this.status=s;
        if(s!=="synced")for(const edit of this.clocks.values())this.cancelTick(edit);
        if((previous==="daily limit" || previous==="catching up") && s==="synced")this.blocked.clear();
        if(s==="connecting"){
            this.transportScope.abort();this.transportScope=new AbortController();
            this.generation++;
            this.cursorCeiling=Infinity;
            this.failed.clear();this.blocked.clear();
        }
        if(s!=="synced" && s!=="daily limit" && s!=="catching up"){
            if(s!=="connecting")this.transportScope.abort();
            this.generation++;
            this.inflight.clear();
            this.codec.clearNoteCheckpoints();
            for(const waiter of this.waiting.values())waiter.reject(Error("Connection changed"));
            this.waiting.clear();
            this.peers.clear();
            this.clearPresenceWake();
            this.recoveryAsked.clear();
        }
        if(s==="synced" || s==="daily limit") {
            if(s==="synced")for(const item of this.clocks.keys())this.scheduleTick(item);
            this.syncPass().catch(e=>this.adapter.problem(undefined,e));
            for(const item of this.focused)this.presence(item,true).catch(e=>this.adapter.problem(item,e));
        }
        this.showStatus();
    }
    serialize<T>(item:string, action:()=>Promise<T>):Promise<T> {
        const old=this.tasks.get(item)??Promise.resolve(),next=old.then(action);
        const tail=next.then(()=>{},()=>{});
        this.tasks.set(item,tail);
        void tail.then(()=>{if(this.tasks.get(item)===tail)this.tasks.delete(item)});
        return next;
    }
    private observe(item:string,p:Promise<unknown>){p.catch(e=>{
        if(e instanceof TooLarge)this.pauseSize(item).catch(err=>this.adapter.problem(item,err));
        else this.adapter.problem(item,e);
    })}
    private initial(item:string,incarnation:string,kind:string):Opened {
        return {vault:this.codec.vault,item:itemPart(item),incarnation:itemPart(incarnation),kind,
            version:1,rev:0,epoch:this.keys.epoch,op:"0".repeat(32),path:null,deleted:true,last:{},content:null};
    }
    private commitReporter(item:string){return (error?:unknown)=>this.adapter.committed?.(item,error)}
    private open(h:Opened,owner?:symbol,stored?:State<Opened,Value>,attached?:(path:string|null)=>void,together?:ClientDatabase):Promise<Local> {
        const key=h.item+"/"+h.incarnation;
        this.current.set(h.item,key);
        const known=this.sessions.get(key);
        if(known)return known;
        const pending=(async()=>{
            if(stored===undefined && h.rev){
                const key="item/"+JSON.stringify([this.codec.vault,h.item,h.incarnation]);
                stored=await this.db.update<State<Opened,Value>,State<Opened,Value>|undefined>(key,row=>({result:row}));
            }
            const check=this.db.upgrade;
            const checking=check && stored && 'item/'+JSON.stringify([this.codec.vault,h.item,h.incarnation]);
            if(checking && stored)check.inspect(checking,stored);
            const parts=await this.adapter.attach(h,ref=>this.codec.attachment(ref,owner),stored,owner,together!==undefined);
            const local=await LocalItem.open(together??this.db,{device:this.display,initialBase:this.initial(h.item,h.incarnation,h.kind),
                committed:this.commitReporter(h.item),residency:parts.residency,link:this.link,merge:parts.merge,adapter:parts.adapter,equal},parts.disk,()=>{
                parts.bind?.();
                if(!parts.join)return;
                this.codec.checkOpened(h);
                const disk=parts.join();
                if(disk!==undefined)return {base:h,disk};
            }).catch(error=>{parts.unbind?.();throw error});
            if(parts.path!==undefined)attached?.(parts.path);
            if(checking && stored)await check.observe(checking,stored,parts.path,parts.disk,()=>local.review(),
                (path,base,disk)=>this.adapter.startupEdit?.(path,base,disk)??false);
            if(local.missing)this.adapter.itemStatus?.(h.item,"missing on this device");
            return local;
        })();
        this.sessions.set(key,pending);
        pending.catch(()=>{if(this.sessions.get(key)===pending)this.sessions.delete(key)});
        return pending;
    }
    async create(path:string,kind:"note"|"attachment",item=fresh(),inc=fresh()) {
        checkPath(path);
        // The creation placement becomes durable the moment retry() lands; the
        // mark must already be there, inside the chain, before that mutation.
        // Enrollment can also defer or fail before any durable work exists (the
        // host catches the deferral), so the chain's end runs the same
        // mark-or-retire predicate as the settle point and the answer tail: a
        // creation that left no durable work releases its mark instead of
        // leaving the generated id orphaned for the gated sweeps.
        await this.serialize(item,async()=>{
            this.touchedItems.add(item);
            try{
                const local=await this.open({...this.initial(item,inc,kind),path});
                await local.retry({path,deleted:false});
            }finally{
                const session=this.localFor(item);
                const local=session===undefined?undefined:await session.catch(()=>undefined);
                if(!local)this.touchedItems.delete(item);
                else{
                    const after=await local.state().catch(()=>undefined);
                    if(after && !this.inflight.has(item) && !after.attempts?.length && !after.placement && !after.intent && !after.dirty)
                        this.touchedItems.delete(item);
                }
            }
        });
        await this.flush(item);
        return item;
    }
    private storedKeys(item:string){
        return this.db.keys('item/'+JSON.stringify([this.codec.vault,item]).slice(0,-1)+',');
    }
    private async storedState(item:string,key?:string){
        key??=(await this.storedKeys(item))[0];
        if(key)return this.db.update<State<Opened,Value>,State<Opened,Value>|undefined>(key,s=>({result:s}));
    }
    async itemKind(item:string){return (await this.storedState(item))?.base.kind}
    // The session an item-id lookup resolves to: the caller's incarnation when it
    // knows one, else the incarnation opened last. Cannot misroute frames — those
    // always name their own head.
    private localFor(item:string,inc?:string):Promise<Local>|undefined {
        const key=inc!==undefined?item+"/"+inc:this.current.get(item);
        return key!==undefined?this.sessions.get(key):undefined;
    }
    private async storedItem(item:string,key?:string){
        const known=await this.localFor(item,key!==undefined?storedIdentity(key).inc:undefined);
        if(known)return known;
        const stored=await this.storedState(item,key);
        if(!stored)return;
        const base=stored.base;
        if(base.path!==null)checkPath(base.path);
        return this.open(base,undefined,stored);
    }
    async itemIds(includePaused=false,limit?:number){
        const ids=new Set((await this.db.keys('item/'+JSON.stringify([this.codec.vault]).slice(0,-1)+',',limit)).map(k=>storedIdentity(k).item));
        if(includePaused)for(const key of await this.db.keys(this.prefix+'oversize/')){
            const id=key.slice(key.lastIndexOf('/')+1);
            if(await this.sizePaused(id))ids.add(id);
        }
        return [...ids];
    }
    get sessionId(){return this.screen}
    present(item:string){return [...this.peers.get(item)??[]].filter(([,peer])=>peer.expires>Date.now()).map(([id])=>id)}
    async openKnown(activePath?:string,afterPriority?:()=>void){
        const progress=this.mapping=new StartupProgress();
        try{
            if(activePath){
                this.activeOpening=this.db.uniquePathKey(this.codec.vault,activePath,'active')
                    .then(key=>key && this.openPriority(key,activePath)).catch(()=>{this.db.upgrade?.issue('active','read',activePath);return undefined});
                await this.activeOpening;
            }
            afterPriority?.();
            await this.openStored(progress);
            await this.db.finishUpgrade();
        }catch(error){
            await this.db.finishUpgrade(true);
            throw error;
        }finally{progress.end()}
    }
    /** Hints only select candidates. Attach under the normal item chain, after
     * confirming the identity and ruling out any order-dependent ownership. */
    private async openPriority(key:string,activePath?:string){
        if(!key.startsWith('item/'))return;
        const {item,inc}=storedIdentity(key);
        if(key!=='item/'+JSON.stringify([this.codec.vault,item,inc]))return;
        return this.serialize(item,async()=>{
            const row=await this.storedState(item,key), b=row?.base;
            if(!row || !b || b.item!==item || b.incarnation!==inc || b.vault!==this.codec.vault ||
                b.version!==1 || b.kind!=='note' || b.deleted || !(b.rev>0) || typeof b.content!=='string' ||
                !b.path || row.intent || row.placement || row.replacement || row.pins.length ||
                row.attempts?.some(a=>a.put.path!==b.path || a.put.deleted) ||
                (activePath!==undefined ? b.path!==activePath : !row.dirty && !row.attempts?.length))return;
            if(await this.db.uniquePathKey(this.codec.vault,b.path,activePath===undefined?'pending':'lookup')!==key)return;
            const siblings=await this.db.keys('item/'+JSON.stringify([this.codec.vault,item]).slice(0,-1)+',',2);
            if(siblings.length!==1 || siblings[0]!==key)return;
            checkPath(b.path);
            await this.open(b,undefined,row);
            return key;
        });
    }
    /** Leading rows in order, with undefined for any that is not a plain settled note. A
     * failed scan, such as one unreadable row, answers for the first alone. */
    private settledRows(keys:string[]){
        return this.db.rows<State<Opened,Value>>(keys,Math.min(OPEN_TEXT,Math.floor(this.codec.allowance.bytes/4)),
            (row,key)=>settledText(row,key,this.codec.vault)?.length).catch(()=>{
                this.db.upgrade?.issue('scan','scan');
                return [undefined];
            });
    }
    private async openStored(progress:StartupProgress){
        const live=new Map<string,string>(), displaced=new Map<string,string>(), pending:[string,string][]=[];
        const open=async (item:string,key:string,action:()=>Promise<unknown>,path?:string)=>{
            try{await this.serialize(item,action)}
            catch(error){
                this.db.upgrade?.issue(key,'read',path);
                if(error instanceof TooLarge)await this.pauseSize(item);
                else this.adapter.problem(item,error);
            }
        };
        const opened=(key:string,base:Opened,path:string|null)=>{
            const check=this.db.upgrade;
            if(check){
                check.mapped(key,path);
                if(path && live.has(path) && live.get(path)!==key)check.issue(key,'duplicate',path);
            }
            if(!path)return;
            live.set(path,key);
            if(base.kind==='note' && path===base.path && !base.deleted){
                const original=path.replace(/ \(conflict [0-9a-f]{6}\)(?=\.[^./]+$)/, '');
                if(original!==path && conflictName(original,base.item)===path)displaced.set(original,key);
            }
        };
        const alone=(key:string)=>{
            const item=storedIdentity(key).item;
            return open(item,key,async()=>{
                const stored=await this.storedState(item,key);
                if(!stored){this.db.upgrade?.issue(key,'record');return}
                const {base}=stored;
                if(this.db.upgrade && key!=='item/'+JSON.stringify([base.vault,base.item,base.incarnation])){
                    this.db.upgrade.inspect(key,stored);
                    this.db.upgrade.issue(key,'record',upgradePath(stored));
                    return;
                }
                if(this.samePathRevival(stored) && base.path){
                    // Separation can rewrite pending work before the first attach.
                    this.db.upgrade?.inspect(key,stored);
                    this.db.upgrade?.issue(key,'displaced',base.path);
                    pending.push([base.path,key]);
                    return;
                }
                // Attachment can confirm that an interrupted projection already landed.
                let path=storedPath(stored);
                try{
                    if(base.path!==null)checkPath(base.path);
                    await this.open(base,undefined,stored,value=>{path=value});
                }catch(error){
                    this.db.upgrade?.issue(key,path && live.has(path) ? 'duplicate' : 'read',upgradePath(stored));
                    throw error;
                }
                opened(key,base,path);
            });
        };
        const prefix='item/'+JSON.stringify([this.codec.vault]).slice(0,-1)+',';
        let after:string|undefined,indexing=true;
        while(true){
            const keys=await this.db.keys(prefix,SCAN_ROWS,after);
            for(let at=0;at<keys.length;){
                const rows=await this.settledRows(keys.slice(at,at+OPEN_ROWS));
                for(let i=0;i<rows.length;){
                    const run=await this.openTogether(keys,at,rows,i,open);
                    for(const [n,path] of run.entries()){
                        const key=keys[at+i+n]!;
                        if(path===undefined)await alone(key);
                        else opened(key,rows[i+n]!.base,path);
                    }
                    i+=run.length;
                    if(i<rows.length)await alone(keys[at+i++]!);
                }
                at+=rows.length;
                progress.advance(keys[at-1]!);
            }
            // A failed optional checkpoint leaves the suffix authoritative. Let
            // ordinary reconciliation finish, and retry the index on relaunch.
            if(indexing)await this.db.indexNextPage().catch(()=>{indexing=false;this.db.upgrade?.issue('index','index')});
            this.db.upgrade?.advance(keys.length);
            if(keys.length<SCAN_ROWS)break;
            after=keys[keys.length-1];
        }
        for(const [path,key] of pending){
            const item=storedIdentity(key).item;
            await open(item,key,async()=>{
                const owner=live.get(path);
                if(owner){
                    const liveBase=(await this.storedState('',owner))?.base;
                    if(liveBase){
                        let alternate=conflictName(path,item);
                        while(live.has(alternate) || await this.adapter.pathExists?.(alternate))alternate=conflictName(path,fresh());
                        await this.separateRevival(key,liveBase.content,alternate);
                    }
                }
                const local=await this.storedItem(item,key);
                if(local){
                    const attached=storedPath(await local.state());
                    if(attached)live.set(attached,key);
                }
            },path);
        }
        for(const [path,copyKey] of displaced){
            const key=live.get(path);
            if(!key)continue;
            const item=storedIdentity(key).item;
            const copyItem=storedIdentity(copyKey).item;
            await open(item,key,async()=>{
                const local=await this.storedItem(item,key);
                if(!local?.missing)return;
                const state=await local.state(), base=state.base;
                // A moved live head starts at revision one without a writer. The
                // old mover could rename its file to the revived item's conflict
                // name while leaving this accepted head at the original path.
                if(base.rev!==1 || Object.keys(base.last).length || typeof base.content!=='string' ||
                    state.mine!==undefined || state.placement || state.intent || state.attempts?.length)return;
                // The displaced copy is read under the COPY's own chain when it is
                // a different item: with the connection opening before openKnown
                // finishes, a receipt for the copy can arrive while this open is in
                // flight, and the sessions promise-dedupe alone does not order
                // same-item work. But two stored incarnations of one item id make
                // the copy the SAME item, and serialize chains by item id alone —
                // re-entering it here would enqueue behind the very callback
                // awaiting it — so the same-id read runs inline in the already-
                // held chain of the revived head, which orders it just the same.
                // No cycle either way: the only nested serializations anywhere are
                // enrollment (item -> 'path/<path>' -> a freshly generated item)
                // and the distinct-id branch here (original -> copy), and nothing
                // done inside a copy's chain (storedItem/open/state/sample) ever
                // acquires another chain; same-id copies never take a second
                // chain at all. The acquisition graph stays a DAG.
                const copy=await (copyItem===item
                    ?this.readDisplacedCopy(copyItem,copyKey,base.content)
                    :this.serialize(copyItem,()=>this.readDisplacedCopy(copyItem,copyKey,base.content)));
                if(copy)await local.answerMissing('bring back');
            },path);
        }
        const check=this.db.upgrade;
        if(!check)return;
        await check.confirm(async key=>{
            const {item,inc}=storedIdentity(key);
            const local=await this.localFor(item,inc);
            return local && (await local.review()).state;
        },async (key,path)=>{
            // A tombstone attaches at null without reading its former path.
            // Wait for the full mapping so a different item can prove reuse.
            const {item,inc}=storedIdentity(key);
            if(this.current.get(item)!==item+'/'+inc || this.adapter.ownsPath?.(path,item,inc))return false;
            const owner=live.get(path);
            if(!owner)return this.adapter.upgradePathAbsent
                ?await this.adapter.upgradePathAbsent(path)===true
                :await this.adapter.pathExists?.(path)===false;
            const other=storedIdentity(owner);
            if(other.item===item || check.hasIssue(owner))return false;
            const local=await this.localFor(other.item,other.inc);
            if(!local)return false;
            const {state,missing}=await local.review(),base=state.base;
            return !missing && !base.deleted && base.rev>0 && base.path===path && storedPath(state)===path &&
                base.item===other.item && base.incarnation===other.inc && base.vault===this.codec.vault &&
                this.current.get(other.item)===other.item+'/'+other.inc &&
                this.adapter.ownsPath?.(path,other.item,other.inc)===true;
        });
        for(const [path,key] of live){
            const {item,inc}=storedIdentity(key);
            try{
                if(this.current.get(item)!==item+'/'+inc || this.adapter.ownsPath?.(path,item,inc)===false)
                    check.issue(key,'displaced',path);
            }catch{check.issue(key,'displaced',path)}
        }
    }
    /** Open the leading settled notes at once, with their opening writes grouped. Returns a
     * result per note: its path, null once its failure is reported, or undefined if it was
     * never attached and must open alone.
     *
     * Attachment reserves a settled note's path before its first await, so the reservations
     * land in key order. A second claim on a path, an item this client has already opened, a
     * busy chain, or any row that is not a plain settled note ends the run and opens alone.
     * An item never opened here cannot have a newer row than the one just read, because
     * every writer of an item row goes through its session. */
    private async openTogether(keys:string[],at:number,rows:(State<Opened,Value>|undefined)[],start:number,
        open:(item:string,key:string,action:()=>Promise<unknown>,path:string)=>Promise<void>):Promise<(string|null|undefined)[]>{
        const run:Promise<string|null|undefined>[]=[],claimed=new Set<string>();
        const batch:string[]=[];
        let together:ClientDatabase;
        for(let n=start;n<rows.length;n++){
            // settledRows already checked each accepted row against its key.
            const stored=rows[n];
            if(!stored)break;
            const text=stored.base.content as string;
            const {base}=stored,item=base.item,path=base.path!;
            let quiet=!claimed.has(path) && !this.tasks.has(item) && !this.current.has(item);
            try{quiet&&=this.adapter.settledFile?.(path,text)!==false}catch{quiet=false}
            if(!quiet)break;
            claimed.add(path);
            batch.push(keys[at+n]!);
            run.push((async()=>{
                let result:string|null|undefined=null;
                await open(item,keys[at+n]!,async()=>{
                    if(this.current.has(item)){result=undefined;return}
                    checkPath(path);
                    let attached:string|null=path;
                    await this.open(base,undefined,stored,value=>{attached=value},together);
                    result=attached;
                },path);
                return result;
            })());
        }
        // serialize schedules its action on a promise, after the run is formed.
        if(batch.length)together=this.db.openings(batch);
        return Promise.all(run);
    }
    /** The displaced-copy match the revived head can bring back: the copy's row
     * opened, not missing, and holding exactly the head's content on disk. The
     * caller supplies the ordering — the copy's chain for a distinct id, the
     * already-held head chain for a same-id second incarnation. */
    private async readDisplacedCopy(copyItem:string,copyKey:string,content:Value|null){
        const copy=await this.storedItem(copyItem,copyKey);
        if(!copy||copy.missing)return undefined;
        await copy.warm();
        const stored=(await copy.state()).base.content;
        return stored===content && copy.sample().value===content?copy:undefined;
    }
    private samePathRevival(s:State<Opened,Value>){
        return s.base.kind==='note' && s.base.deleted && !!s.base.path && s.placement?.revival===true &&
            s.placement.path===s.base.path;
    }
    private separateRevival(key:string,live:Value|null,alternate:string){
        return this.db.update<State<Opened,Value>,void>(key,s=>{
            if(!s || !this.samePathRevival(s))return {result:undefined};
            const keep=(p:Opened)=>{if(!s.pins.some(old=>old.op===p.op))s.pins.push(p)};
            const wish=s.placement!;
            // The old mover seeded the live file as both the tombstone's disk and
            // shown text, with a basis. Item.revive() creates no such basis.
            const duplicate=wish.basis===s.base.op && typeof live==='string' && s.disk===live &&
                wish.shown===live && (s.mine===undefined || s.mine===live) && !s.intent && !s.replacement?.release.length;
            const target=s.mine??s.intent?.target??wish.shown;
            const texts=[s.mine,s.disk,wish.shown,s.intent?.target,s.intent?.sample.value];
            for(const attempt of s.attempts??[]){
                for(const pin of attempt.put.keep)keep(pin);
                texts.push(attempt.mine,attempt.put.head.content??undefined);
            }
            // Keep independent private text in History, as move replay does.
            // Text already held by the live item needs no extra copy.
            for(const value of texts){
                if(typeof value==='string' && value!==live && (duplicate || value!==target) && !s.pins.some(pin=>pin.content===value))
                    keep({...s.base,op:fresh(),deleted:false,deletedFrom:undefined,content:value});
            }
            delete s.previousPath;delete s.disk;delete s.attempts;
            if(duplicate){
                delete s.placement;delete s.intent;delete s.mine;delete s.dirty;
                delete s.replacement; // There are no protected-version releases to carry.
            }else{
                s.placement={...wish,id:fresh(),path:alternate,shown:target};
                s.mine=target;
                (s.notices??=[]).push({type:'name-taken',op:wish.id,item:s.base.item,
                    device:this.display,path:s.base.path,rev:s.base.rev});
            }
            return {put:s,result:undefined};
        });
    }
    async item(item:string,expose=true):Promise<Local>{
        const local=await this.storedItem(item);
        if(!local)throw Error("Item is unavailable");
        await local.warm(expose);
        return local;
    }
    async review(item:string){
        const local=await this.storedItem(item);
        if(!local)throw Error("Item is unavailable");
        return local.review();
    }
    async answerMissing(item:string,answer:"delete everywhere"|"bring back",expected?:{op:string;path:string},absent?:()=>Promise<boolean>){
        return this.serialize(item,async()=>{
            this.touchedItems.add(item);
            const local=await this.item(item);
            const state=await local.state();
            if(!local.missing || expected && (state.base.op!==expected.op || state.base.path!==expected.path) || absent && !await absent())return false;
            await local.answerMissing(answer);this.adapter.itemStatus?.(item,"ready");await this.publish(item);return true;
        });
    }
    async syncPass(){
        const signal=this.transportScope.signal;
        await this.recover();
        if(this.status!=='synced'||signal.aborted)return;
        try{
            if(this.keys.epoch && this.adapter.publishInventory){
                await this.adapter.publishInventory(this.prefix,signal);
                if(signal.aborted)return;
                const inbox=this.prefix+'in/';
                const items=new Set((await this.db.keys(inbox)).map(key=>key.slice(inbox.length).split('/')[0]!));
                for(const item of items)this.observe(item,this.serialize(item,async()=>{await this.drain(item);await this.publish(item)}));
            }
            if(this.afterCatchUp){
                await this.settled();
                if(!signal.aborted && this.status==='synced' && !this.waitingForList && this.cursorCeiling===Infinity)
                    await this.afterCatchUp?.();
            }
        }catch(error){if(!signal.aborted)this.adapter.problem(undefined,error)}
    }
    resumePending(){return this.recover()}
    private async recover(){
        const full=!this.settledOnce, inbox=this.prefix+"in/", revision=this.statusRevision;
        // Only a continuously synced client can rely on receive() to drain
        // arrivals behind the inbox read. A queued edit may not be marked yet.
        // If either condition changes, restart in item-then-inbox order.
        const idle=()=>this.status==="synced" && revision===this.statusRevision &&
            !this.tasks.size && !this.touchedItems.size && !this.unopenedItems.size;
        if(!full && idle() && !(await this.db.keys(inbox)).length && idle() &&
            !(await this.db.keys(this.prefix+"snapshot/")).length && idle())return;
        const attempted=new Set<string>();
        if(full && this.mapping){
            const priority=async(key:string)=>{
                const {item,inc}=storedIdentity(key);
                try{
                    await this.serialize(item,async()=>{
                        if(this.current.get(item)!==item+'/'+inc)return;
                        attempted.add(key);
                        this.touchedItems.add(item);
                        await this.drain(item);await this.publish(item);
                    });
                }catch(error){this.adapter.problem(item,error)}
            };
            const active=await this.activeOpening;
            if(active)await priority(active);
            // Bound speculative work. The full pass below also handles old rows,
            // stale hints, complicated placements and additional pending items.
            const hints=await this.db.pendingItemKeys(this.codec.vault,8,{active}).catch(()=>[]);
            for(const key of hints){
                if(key!==active && await this.openPriority(key).catch(()=>undefined))await priority(key);
            }
        }
        const localKeys=await this.db.keys('item/'+JSON.stringify([this.codec.vault]).slice(0,-1)+',');
        const paused=new Set(full ? (await this.db.keys(this.prefix+"oversize/")).map(k=>k.slice(k.lastIndexOf("/")+1)) : []);
        const pendingKeys=await this.db.keys(inbox);
        const inboxItems=new Set(pendingKeys.map(k=>k.slice(inbox.length).split("/")[0]!));
        const ids=new Set(inboxItems);
        // One item id can hold several stored incarnations. Keep every row so the
        // first pass can open and reconcile each — pending work can hide in any
        // of them, not just the incarnation opened last.
        const rows=new Map<string,string[]>();
        for(const key of localKeys){
            const item=storedIdentity(key).item;
            const list=rows.get(item);
            if(list)list.push(key);
            else{rows.set(item,[key]);ids.add(item)}
        }
        if(this.status==="synced"){
            for(const key of await this.db.keys(this.prefix+"snapshot/")){
                const id=key.slice(key.lastIndexOf("/")+1);
                this.serialize("snapshot/"+id,()=>this.finishSnapshot(id)).catch(e=>this.adapter.problem(id,e));
            }
        }
        const recoverItem=(item:string)=>this.observe(item,this.serialize(item,async()=>{
            const inbox=inboxItems.has(item);
            const reopen=full || this.unopenedItems.has(item);
            if(!inbox && !reopen && !this.touchedItems.has(item))return;
            if(await this.sizePaused(item))return;
            const keys=rows.get(item)??[];
            if(reopen || inbox){
                this.unopenedItems.delete(item);
                for(const key of keys){
                    const previous=this.current.get(item);
                    try{await this.storedItem(item,key)}
                    catch(error){
                        this.unopenedItems.add(item);
                        const current=this.current.get(item);
                        if(current!==undefined && !this.sessions.has(current) &&
                            previous!==undefined && this.sessions.has(previous))this.current.set(item,previous);
                        if(error instanceof TooLarge)await this.pauseSize(item);
                        else this.adapter.problem(item,error);
                    }
                }
            }
            if(inbox)await this.drain(item);
            // Mark durable work before publish can fail. Later sweeps only check
            // sibling rows for IDs that already have a reason to run.
            if(reopen || keys.length>1){
                const key=await this.reconcilePending(item,keys);
                if(key!==undefined)this.current.set(item,key);
            }
            await this.publish(item);
            // Publishing can freeze an edit the row did not show above, and then be
            // unable to send it: offline, or at the daily limit. Keep that marked too.
            if(reopen && !this.inflight.has(item))await this.reconcilePending(item,keys);
        }));
        // With startup opening the rows, a full pass over every note would fill each chain
        // and force them open one at a time. Known work still starts at once. The other
        // single rows are examined in groups, and only those proven idle are left out.
        const mapping=full?this.mapping:undefined, quiet:string[]=[];
        for(const item of ids){
            const keys=rows.get(item);
            // The early attempt was this item's pass, including a refused send
            // or transient failure. Keep its mark for the next connection.
            if(keys?.length===1 && attempted.has(keys[0]!) && !inboxItems.has(item) &&
                revision===this.statusRevision)continue;
            if(mapping && keys?.length===1 && !inboxItems.has(item) && !paused.has(item) &&
                !this.touchedItems.has(item) && !this.unopenedItems.has(item))quiet.push(keys[0]!);
            else recoverItem(item);
        }
        if(full){
            this.settledOnce=true;
            // The settle point reconciles per item, inside each item's own chain —
            // the same conditional predicate as the answer tail and the first pass.
            // Items whose full-pass work is fully consumed drop their marks; items
            // with durable pending work (an offline or daily-limit attempt that could
            // not dispatch, a held replacement, an unreported disk save, or a second
            // incarnation's attempt) keep them so gated sweeps resume them.
            // Mutations queued after these actions land later in the same chain and
            // re-mark, so the order is safe. Marks made after this snapshot are left
            // for later sweeps.
            for(const item of [...this.touchedItems])
                this.observe(item,this.serialize(item,async()=>{
                    const key=await this.reconcilePending(item,rows.get(item)??[]);
                    if(key!==undefined)this.current.set(item,key);
                }));
            if(mapping && quiet.length)this.serialize("startup/recovery",()=>this.recoverQuiet(quiet,mapping,recoverItem)).catch(error=>{
                this.settledOnce=false; // The next connection must repeat the full pass.
                this.adapter.problem(undefined,error);
            });
        }
    }
    /** The rest of the first full pass: `recover` every note here that cannot be proven idle.
     * Unsent work already in a row goes first and never waits for startup to open its
     * neighbours. Work that opening uncovers, such as an outside edit, follows its group. */
    private async recoverQuiet(keys:string[],mapping:StartupProgress,recover:(item:string)=>void){
        let settled=keys,idle:string|undefined;
        if(mapping.running){
            settled=[];
            for(let at=0;at<keys.length;){
                const rows=await this.settledRows(keys.slice(at,at+SCAN_ROWS));
                for(const row of rows){
                    const key=keys[at++]!;
                    if(row)settled.push(key);
                    else recover(storedIdentity(key).item);
                }
            }
        }
        for(let at=0;at<settled.length;){
            const group=settled.slice(at,at+OPEN_ROWS);
            await mapping.past(group[group.length-1]!);
            // Find the sessions before reading the rows: opening one can change its row.
            const locals=await Promise.all(group.map(async key=>{
                const {item,inc}=storedIdentity(key);
                try{return await this.localFor(item,inc)}catch{return undefined}
            }));
            for(const [n,row] of (await this.settledRows(group)).entries()){
                const key=settled[at++]!,{item}=storedIdentity(key);
                if(!this.provenIdle(key,row,locals[n])){recover(item);continue}
                if(this.codec.allowance.bytes===this.lastBudget)this.fitItems.add(item);
                idle=item;
            }
        }
        // One idle note still takes the whole pass, so the host hears that a sync pass ran.
        if(idle!==undefined)recover(idle);
    }
    /** Whether a full pass over this note would change and send nothing. The row was read
     * after its session opened. Every later change marks the item, holds its chain or
     * starts its clock, so checking those and the live screen now leaves no gap. */
    private provenIdle(key:string,row:State<Opened,Value>|undefined,local:Local|undefined){
        const text=settledText(row,key,this.codec.vault),{item,inc}=storedIdentity(key);
        if(text===undefined || !local || local.missing || this.current.get(item)!==item+"/"+inc || this.tasks.has(item) ||
            this.touchedItems.has(item) || this.unopenedItems.has(item) || this.inflight.has(item) || this.clocks.has(item) ||
            this.focused.has(item) || this.failed.has(item) || this.blocked.has(item) || this.noRoom.has(item) ||
            this.oversized.has(item))return false;
        try{return local.sampleRow(row!).value===text}catch{return false}
    }
    // Run inside the item's chain. The shared mark belongs to every incarnation,
    // including one that has yet to open successfully.
    private async reconcilePending(item:string,rows:string[]){
        const flight=this.inflight.get(item);
        if(flight){
            this.touchedItems.add(item);
            return flight.key;
        }
        const keys=new Set(rows.map(row=>item+"/"+storedIdentity(row).inc));
        const current=this.current.get(item);
        if(current!==undefined)keys.add(current);
        let pending:string|undefined,attempt:string|undefined;
        for(const key of keys){
            const local=await this.sessions.get(key);
            if(!local)continue;
            const state=await local.state();
            if(state.attempts?.length)attempt=key;
            else if(state.placement || state.intent || state.dirty)pending=key;
        }
        const next=attempt??pending;
        if(next!==undefined || this.unopenedItems.has(item))this.touchedItems.add(item);
        else this.touchedItems.delete(item);
        return next;
    }
    private inbox(h:Head){return this.prefix+"in/"+h.item+"/"+h.seq.toString().padStart(16,"0")}
    private async receive(f:Frame){
        if(f.t==="item"){
            if(await this.wasNoticed(f)){
                await this.releaseDelivery(f,this.inbox(f));
                return;
            }
            await this.db.update(this.inbox(f),()=>({put:f,result:undefined}));
            this.failed.delete(f.item);
            if(this.status==="synced" || this.status==="daily limit")
                this.observe(f.item,this.serialize(f.item,async()=>{
                    this.touchedItems.add(f.item);
                    await this.drain(f.item);await this.publish(f.item,true,this.current.get(f.item),f.op);
                }));
            return;
        }
        if(f.t==="ok" || f.t==="refused"){
            const flight=Array.from(this.inflight).find(([,sent])=>sent.op===f.op);
            const item=flight?.[0];
            if(!item || !flight)return;
            // An unanswered put survives locally. Reconnect re-reads the head or resends it.
            this.observe(item,this.serialize(item,async()=>{
                const local=await this.sessions.get(flight[1].key);
                // A session deleted mid-flight took its attempt with it: nothing to apply.
                if(!local)return;
                const head=f.t==="refused"?f.head:null;
                if(head && head.item!==item)throw Error("Wrong refusal item");
                if(f.t==="refused"){
                    this.codec.discardNotePut(f.op);
                    // Retry the exact frozen CAS once with complete content. Its old head may
                    // itself reference the missing piece, so opening that head cannot repair it.
                    if(f.reason==="chunk" && flight[1].delta && this.inflight.get(item)===flight[1]){
                        this.codec.clearNoteCheckpoints();
                        this.inflight.delete(item);
                        await this.publish(item,true,flight[1].key,undefined,f.op);
                        return;
                    }
                }
                const other=!!head && head.inc!==(await local.state()).base.incarnation;
                // A same-incarnation head we cannot apply leaves the put in
                // flight, as an opening failure does. Keep its durable attempt.
                if(head && !other && await this.wasNoticed(head)){
                    await this.releaseDelivery(head,this.inbox(head));
                    return;
                }
                let revisionUnavailable=false;
                await this.codec.allowance.delivery(async owner=>{
                    if(f.t==="ok"){
                        const attempt=(await local.state()).attempts?.find(a=>a.put.op===f.op);
                        if(attempt?.put.keep.length){
                            const h=await this.version(item,{rev:f.rev,n:0},true,owner);
                            if(h.op!==f.op || h.rev!==f.rev)throw Error("Clash readback does not match");
                            await this.adopt(local,h,owner);
                        }else await local.receive({kind:"ok",op:f.op,rev:f.rev},()=>{if(attempt)this.codec.checkLive(attempt.put.epoch)});
                        if(attempt && this.codec.hasPendingNotePut(f.op) && this.inflight.get(item)===flight[1]){
                            const {base}=await local.state();
                            if(base.op===f.op && base.rev===f.rev && base.epoch===attempt.put.epoch)
                                this.codec.confirmNotePut(base);
                        }
                    }
                    else {
                        // A head from another incarnation of this item id can never apply to
                        // this session: keep it for review like an undeliverable delivery —
                        // never a silent drop, and never an inbox row that retries forever.
                        // Any future frame type that stores heads must repeat this guard.
                        if(other && f.head){
                            // Three states, one record: a still-counting mismatch reports the
                            // honest failure; a newly-quarantined one gives its single notice; an
                            // already-noticed replay never re-notifies.
                            const kept=await this.countQuarantine(f.head);
                            if(kept==="quarantined")
                                this.adapter.problem(item,Error("A delivery for this item could not be applied; it is kept for review in Ownsync"));
                            else if(kept==="counting")this.adapter.problem(item,new MismatchedHeader());
                        }else if(f.head){
                            // The cursor alone cannot recover the head nested in this reply.
                            await this.db.update(this.inbox(f.head),()=>({put:f.head,result:undefined}));
                        }
                        const h=f.head && !other ? await this.openCurrent(f.head,0,n=>this.chunk(n),owner):null;
                        revisionUnavailable=f.reason==="rev" && !h;
                        if(h){
                            this.codec.retainOpened(owner,h);
                            await this.verifyCopies(local,h,owner);this.codec.checkOpened(h)
                        }
                        if(f.reason==="chunk")this.blocked.add(item);
                        else if(f.reason==="rev"||f.reason==="full"||f.reason==="path"||f.reason==="epoch"){
                            await local.receive({kind:"refused",op:f.op,reason:f.reason,head:h},()=>{if(h)this.codec.checkOpened(h)});
                            if(f.reason==="full" || f.reason==="epoch" && !this.connection.canWrite(this.keys.epoch))this.blocked.add(item);
                        } else throw Error("Unknown put refusal: "+f.reason);
                        if(f.head && !other)await this.db.update(this.inbox(f.head),()=>({remove:true,result:undefined}));
                        if(this.blocked.has(item))this.adapter.problem(item,Error("Put refused: "+f.reason));
                    }
                });
                if(this.inflight.get(item)?.op===f.op)this.inflight.delete(item);
                const published=this.current.get(item);
                await this.publish(item,true,published,f.t==="ok"?f.op:undefined);
                const rows=await this.storedKeys(item);
                const next=await this.reconcilePending(item,rows);
                // Route durable follow-up work without changing the host's
                // current incarnation. A headless revision refusal leaves the
                // answered attempt waiting for catch-up, with no new work to send.
                if(!this.inflight.has(item) && next!==undefined && next!==published &&
                    !(next===flight[1].key && revisionUnavailable)){
                    await this.publish(item,true,next);
                    await this.reconcilePending(item,rows);
                }
            }));
            return;
        }
        if(f.t==="relay"){
            // Relays are transient. Decrypt outside the connection's serialized delivery callback.
            this.incomingRelay(f.item,f.sealed).catch(error=>this.adapter.problem(f.item,error));
            return;
        }
        const key=f.t==="version"||f.t==="missingVersion" ? "version/"+[f.item,f.rev,f.n].join("/") :
            f.t==="versionInfo"||f.t==="versionsDone"||f.t==="versionsMore" ? "versions/"+f.item :
            f.t==="snapshot"||f.t==="snapshotsDone" ? "snapshots" :
            f.t==="snapshotAnswer" ? "snapshot/"+f.id : f.t==="chunkAnswer" ? "put/"+f.id : "get/"+f.id;
        this.waiting.get(key)?.accept(f);
    }
    private async openCurrent(wire:Head,slot:number,fetch:(id:string)=>Promise<Uint8Array>,owner?:symbol){
        const row="item/"+JSON.stringify([this.codec.vault,wire.item,wire.inc]);
        const check=async()=>{
            const floor=await this.db.update<State<Opened,Value>,number>(row,s=>({result:s?.base.rev?s.base.epoch:0}));
            if(wire.epoch<floor)throw Error("Live version predates item epoch");
        };
        await check();
        const head=await this.codec.openLive(wire,slot,fetch,owner);
        await check();
        this.codec.checkOpened(head);
        return head;
    }
    private async verifyCopies(local:Local,h:Opened,owner:symbol){
        const attempt=(await local.state()).attempts?.find(a=>a.put.op===h.op);
        if(!attempt)return;
        for(const [index,expected] of attempt.put.keep.entries()){
            const copy=await this.version(h.item,{rev:h.rev,n:index+1},true,owner);
            if(copy.op!==expected.op || copy.incarnation!==expected.incarnation || copy.path!==expected.path ||
                copy.rev!==expected.rev || copy.deleted!==expected.deleted ||
                (copy.content===null || expected.content===null ? copy.content!==expected.content : !equal(copy.content,expected.content)))
                throw Error("Clash copy readback does not match");
        }
        return attempt;
    }
    private async adopt(local:Local,h:Opened,owner:symbol){
        this.codec.retainOpened(owner,h);
        const own=(await this.verifyCopies(local,h,owner))?.put.head.content;
        const head=own && typeof own!=="string" && own.stage && h.content!==null && equal(own,h.content)?{...h,content:own}:h;
        await local.pull(head,()=>this.codec.checkOpened(h));
    }
    private async sizePaused(item:string){
        if(this.oversized.get(item)===this.codec.allowance.bytes)return true;
        if(this.codec.allowance.bytes===this.lastBudget && this.fitItems.has(item))return false;
        const limit=await this.db.update<number,number|undefined>(this.prefix+"oversize/"+item,n=>({result:n}));
        if(limit!==this.codec.allowance.bytes){
            if(this.codec.allowance.bytes===this.lastBudget)this.fitItems.add(item);
            return false;
        }
        this.oversized.set(item,this.codec.allowance.bytes);this.adapter.itemStatus?.(item,"too large for this device");
        this.fitItems.delete(item);return true;
    }
    private async pauseSize(item:string){
        this.oversized.set(item,this.codec.allowance.bytes);this.adapter.itemStatus?.(item,"too large for this device");
        await this.db.update(this.prefix+"oversize/"+item,()=>({put:this.codec.allowance.bytes,result:undefined}));
    }
    pausedForDisk(item:string){return this.noRoom.has(item)}
    async waitingReason(id:string,state:State<Opened,Value>){
        if(this.pausedForDisk(id))return 'no room on this device' as const;
        if(await this.sizePaused(id))return 'too large for this device' as const;
        if(this.failed.has(id))return "can't be opened" as const;
        if(this.blocked.has(id))return 'refused' as const;
        if(this.inflight.has(id)||state.attempts?.length||state.placement||state.intent||state.dirty)
            return this.status==='offline'?'offline' as const:'sending' as const;
    }
    async itemStatus(item:string){
        if(this.noRoom.has(item))return "no room for this file on this device";
        if(await this.sizePaused(item))return "too large for this device";
        return (await this.localFor(item))?.missing?"missing on this device":"ready";
    }
    async retryItem(item:string){
        this.noRoom.delete(item);
        await this.db.update(this.prefix+"oversize/"+item,()=>({remove:true,result:undefined}));
        this.oversized.delete(item);this.fitItems.delete(item);this.failed.delete(item);this.adapter.itemStatus?.(item,"ready");
        this.inflight.delete(item);
        await this.serialize(item,async()=>{
            this.touchedItems.add(item);
            await this.storedItem(item);
            await this.drain(item);await this.publish(item);
        });
    }
    async changeBudget(bytes:number){
        if(bytes===this.codec.allowance.bytes)return;
        this.codec.allowance.resize(bytes);
        this.fitItems.clear();this.lastBudget=bytes;
        await this.retrySizePaused();
    }
    async retrySizePaused(){
        for(const key of await this.db.keys(this.prefix+"oversize/"))
            await this.retryItem(key.slice(key.lastIndexOf("/")+1));
    }
    private async drain(item:string) {
        if(this.noRoom.has(item) || this.failed.has(item) || await this.sizePaused(item))return;
        const pending=await this.db.keys(this.prefix+"in/"+item+"/");
        const unprocessed:{key:string;inc:string;rev:number}[]=[];
        for(const key of pending) {
            let frame:Head|undefined;
            try{
                frame=await this.db.update<Head,Head|undefined>(key,v=>({result:v}));
                if(!frame || await this.releaseNoticed(frame,key))continue;
                const packet=frame;
                const local=await this.codec.allowance.delivery(async owner=>{
                    const h=await this.openCurrent(packet,0,n=>this.chunk(n),owner);
                    this.adapter.accept?.(h);
                    const local=await this.open(h,owner);
                    await this.adopt(local,h,owner);
                    return local;
                });
                await this.db.update(key,()=>({remove:true,result:undefined}));
                // since() supplies current heads. An authenticated successor carries the last
                // operation map and supersedes an earlier unreadable delivery of this same item.
                for(const earlier of unprocessed){
                    if(earlier.inc===packet.inc && earlier.rev<packet.rev)
                        await this.db.update(earlier.key,()=>({remove:true,result:undefined}));
                }
                this.failed.delete(item);
                // Only this session's own stale binding is cleaned up here; a put
                // another incarnation dispatched stays bound to that incarnation.
                const flying=this.inflight.get(item);
                if(flying?.key===item+"/"+packet.inc && flying.op!==(await local.enqueue())?.op)this.inflight.delete(item);
            }catch(e){
                if(e instanceof TooLarge){await this.pauseSize(item);break}
                let state:"counting"|"quarantined"|"noticed"="counting";
                if(e instanceof MissingOpening)this.waitForList(true);
                else{
                    // "A delivery that cannot be applied after three honest connection cycles quarantines
                    // once: sealed head kept locally, Worker retention keeps it re-fetchable, cursor
                    // advances, one notice — never a silent skip." Quarantine-class failures are only
                    // InvalidPath and the incarnation-mismatch error of item.ts check(); everything
                    // else keeps today's retention behavior. A replay of an already-quarantined
                    // delivery releases its inbox row immediately — the record is already kept and
                    // noticed, and a replayed delivery must not re-pin the cursor.
                    if(frame && (e instanceof InvalidPath || e instanceof MismatchedHeader))
                        state=await this.countQuarantine(frame);
                    if(frame && state!=="counting"){
                        await this.releaseDelivery(frame,key);
                        if(state==="quarantined")
                            this.adapter.problem(item,Error("A delivery for this item could not be applied; it is kept for review in Ownsync"));
                    }
                    else{
                        this.failed.add(item);
                        this.adapter.problem(item,e);
                    }
                }
                if(frame && state==="counting")unprocessed.push({key,inc:frame.inc,rev:frame.rev});
            }
        }
        if(this.waitingForList && pending.length && (unprocessed.length<pending.length || this.failed.has(item))){
            const inbox=this.prefix+"in/";
            const remaining=await this.db.keys(inbox);
            if(!remaining.some(key=>{
                const other=key.slice(inbox.length).split("/")[0]!;
                return !this.failed.has(other) && this.oversized.get(other)!==this.codec.allowance.bytes;
            }))this.waitForList(false);
        }
        return pending.length===0;
    }
    private quarantineKey(frame:Head){return this.prefix+"unreadable/"+frame.item+"/"+frame.seq}
    private sameDelivery(a:Head,b:Head){
        return a.item===b.item && a.seq===b.seq && a.inc===b.inc && a.rev===b.rev && a.op===b.op &&
            a.epoch===b.epoch && a.path===b.path && a.deleted===b.deleted && a.at===b.at &&
            a.chunks.length===b.chunks.length && a.chunks.every((chunk,i)=>chunk===b.chunks[i]) &&
            a.head.length===b.head.length && a.head.every((byte,i)=>byte===b.head[i]);
    }
    private async wasNoticed(frame:Head){
        const record=await VaultClient.readQuarantined(this.db,this.quarantineKey(frame));
        return !!record && record.failures<0 && this.sameDelivery(record.head,frame);
    }
    private async releaseNoticed(frame:Head,key:string){
        return await this.wasNoticed(frame) && await this.releaseDelivery(frame,key);
    }
    private releaseDelivery(frame:Head,key:string){
        return this.db.update<Head,boolean>(key,current=>{
            if(!current)return {result:true};
            return this.sameDelivery(current,frame)?{remove:true,result:true}:{result:false};
        });
    }
    private static readonly QUARANTINE_AFTER=3;
    // Read-or-create the quarantine record, then count one honest connection cycle
    // (this.generation increments on every reconnect; same-cycle retries do not
    // double-count). The answer names the state this failure leaves the delivery
    // in, and the caller treats each state differently:
    //   "counting"    — retained for the next honest cycle;
    //   "quarantined" — this failure crossed the threshold: the record is kept
    //                   as the noticed marker and the caller releases the inbox
    //                   row together with its one notice;
    //   "noticed"     — the record already shows a quarantined, noticed
    //                   delivery: the caller releases the inbox row immediately
    //                   on receipt; a replayed delivery must not re-pin the
    //                   cursor or re-notify.
    private async countQuarantine(frame:Head):Promise<"counting"|"quarantined"|"noticed">{
        const key=this.quarantineKey(frame);
        const record=await VaultClient.readQuarantined(this.db,key,frame);
        // Preserve the kept copy if conflicting data reuses the same slot.
        if(!this.sameDelivery(record.head,frame))return "counting";
        if(record.failures<0)return "noticed";
        if(record.lastGeneration===this.generation)return "counting";
        record.lastGeneration=this.generation;
        record.failures++;
        const quarantined=record.failures>=VaultClient.QUARANTINE_AFTER;
        if(quarantined)record.failures=-1;
        await this.db.update<Quarantined,void>(key,()=>({put:record,result:undefined}));
        return quarantined?"quarantined":"counting";
    }
    // A legacy record predating the count is a bare wire Head: one honest cycle
    // already burned, so it parses as failures=1 and needs two more cycles.
    private static async readQuarantined(db:ClientDatabase,key:string,fresh:Head):Promise<Quarantined>;
    private static async readQuarantined(db:ClientDatabase,key:string):Promise<Quarantined|undefined>;
    private static async readQuarantined(db:ClientDatabase,key:string,fresh?:Head):Promise<Quarantined|undefined>{
        const stored=await db.update<Quarantined|Head,Quarantined|Head|undefined>(key,row=>({result:row}));
        if(stored===undefined)return fresh!==undefined?{head:fresh,failures:0,lastGeneration:-1}:undefined;
        if(typeof (stored as Partial<Quarantined>).failures==="number" && typeof (stored as Partial<Quarantined>).lastGeneration==="number" &&
            typeof (stored as Partial<Quarantined>).head==="object" && (stored as Partial<Quarantined>).head!==null){
            const record=stored as Quarantined;
            return {head:record.head,failures:record.failures,lastGeneration:record.lastGeneration};
        }
        return {head:stored as Head,failures:1,lastGeneration:-1};
    }
    private static async keptDeliveries(db:ClientDatabase,prefix:string):Promise<{item:string;seq:number}[]>{
        const rows:{item:string;seq:number}[]=[];
        for(const key of await db.keys(prefix)){
            const [item,position]=key.slice(prefix.length).split("/");
            const seq=Number(position);
            if(item && Number.isSafeInteger(seq) && seq>=0)rows.push({item,seq});
        }
        return rows.sort((a,b)=>a.item<b.item?-1:a.item>b.item?1:a.seq-b.seq);
    }
    quarantinedDeliveries(){
        return VaultClient.keptDeliveries(this.db,this.prefix+"unreadable/");
    }
    async dropQuarantined(item:string,seq:number){
        if(!Number.isSafeInteger(seq) || seq<0)throw Error("Invalid recovery sequence");
        item=itemPart(item);
        // The kept copy goes, and a still-live inbox row for the same delivery
        // goes with it — the same key derivation the quarantine release uses —
        // so a dropped delivery can neither re-pin the cursor nor, on its next
        // honest cycle, recreate the entry.
        await this.db.update(this.prefix+"unreadable/"+item+"/"+seq,()=>({remove:true,result:undefined}));
        await this.db.update(this.prefix+"in/"+item+"/"+seq.toString().padStart(16,"0"),()=>({remove:true,result:undefined}));
    }
    private static async keptHead(db:ClientDatabase,prefix:string,item:string,seq:number){
        if(!Number.isSafeInteger(seq) || seq<0)throw Error("Invalid recovery sequence");
        const wire=(await VaultClient.readQuarantined(db,prefix+itemPart(item)+"/"+seq))?.head;
        if(!wire || wire.item!==item || wire.seq!==seq)throw Error("Recovery version unavailable");
        return wire;
    }
    async recoverUnreadable(item:string,seq:number){
        return this.codec.recoverContent(await VaultClient.keptHead(this.db,this.prefix+"unreadable/",item,seq),n=>this.chunk(n));
    }
    /** Inspect kept deliveries after the replica has stopped, without applying any of them. */
    static keptReview(host:string,keys:VaultKeys,db:ClientDatabase,budget:OpenBudget,signal:AbortSignal){
        const prefix="vault/"+Array.from(keys.vaultId,b=>b.toString(16).padStart(2,"0")).join("")+"/unreadable/";
        const codec=new ItemSeal(keys,{read:async()=>undefined,write:async()=>{throw Error("Read-only recovery")}},budget);
        return {
            deliveries:()=>VaultClient.keptDeliveries(db,prefix),
            recover:async(item:string,seq:number)=>{
                const wire=await VaultClient.keptHead(db,prefix,item,seq);
                if(!wire.chunks.length)return codec.recoverContent(wire,async()=>{throw Error("Missing kept delivery chunk")});
                return InventorySocket.use(host,keys,budget,socket=>codec.recoverContent(wire,n=>socket.chunk(n)),
                    AbortSignal.any([signal,AbortSignal.timeout(10000)]));
            }
        };
    }
    // Called after the host closes and independently re-reads a materialized file.
    async attachmentWritten(item:string,ref:Attachment){
        const state=await (await this.item(item)).state();
        if(!state.base.rev || !state.base.content || typeof state.base.content==="string" || !equal(state.base.content,ref) || !this.adapter.readAttachment)return false;
        ref=state.base.content;
        if(state.pins.length || state.attempts?.length || state.replacement)return false;
        const key="item/"+JSON.stringify([this.codec.vault,item,state.base.incarnation]);
        const staged=ref.stage?ref.chunks.map(n=>this.prefix+"chunk/"+ref.stage+"/"+n):[];
        return this.codec.attachmentWritten(ref,()=>this.adapter.readAttachment!(ref),names=>
            this.db.removeIf<State<Opened,Value>>(key,[...new Set([...staged,...names.map(n=>this.prefix+"received/"+ref.hash+"/"+n)])],row=>
                !!row && row.base.content!==null && equal(row.base.content,ref) &&
                row.base.op===state.base.op && !row.pins.length && !row.attempts?.length && !row.replacement),state.base.epoch);
    }
    flush(item:string){return this.runFlush(item)}
    private runFlush(item:string,wake?:EditWake){
        return this.serialize(item,async()=>{
            // An explicit host save or close supersedes a queued timer. Check
            // again inside the chain: another edit or focus change can precede us.
            const edit=this.clocks.get(item);
            if(wake && edit?.wake!==wake)return;
            if(edit){
                this.cancelTick(edit);
                if(wake && this.scheduleTick(item,true))return;
                if(wake && edit.current && !edit.current()){
                    this.clocks.delete(item);
                    return;
                }
                edit.current=undefined;
                edit.clock.consume();
                if(!wake && !this.focused.has(item))this.clocks.delete(item);
            }
            this.touchedItems.add(item);
            const empty=await this.drain(item);
            await this.publish(item);
            if(empty && this.status==="synced" && this.waitingForList){
                try{await this.codec.allowance.run(()=>this.inventory(this.keys.epoch))}
                catch(e){if(!(e instanceof MissingOpening))throw e}
            }
            // Closing a clean editor also calls flush. Only retire inside its
            // chain when this session accounts for the entire stored item.
            if(empty && this.settledOnce && !this.focused.has(item) && !this.inflight.has(item) &&
                !this.unopenedItems.has(item) && !this.noRoom.has(item)){
                const local=await this.localFor(item);
                if(!local || local.missing)return;
                const s=await local.state();
                if(s.base.kind!=="note" || s.dirty || s.intent || s.placement || s.attempts?.length ||
                    s.replacement || s.pins.length || s.mine!==undefined || s.disk!==undefined)return;
                const rows=await this.storedKeys(item);
                if(rows.length===1 && storedIdentity(rows[0]!).inc===s.base.incarnation)this.touchedItems.delete(item);
            }
        });
    }
    private async publish(item:string,recheckUnchanged=true,key=this.current.get(item),confirmed?:string,fullOp?:string):Promise<void> {
        if(this.noRoom.has(item) || this.failed.has(item) || await this.sizePaused(item))return;
        const local=key===undefined?undefined:await this.sessions.get(key); if(!local)return;
        const state=await local.state(), rev=state.placement?.fetchRevision;
        if(rev!==undefined && this.connection.canWrite(this.keys.epoch) && (this.status==="synced" || this.status==="daily limit")){
            const generation=this.generation;
            let version:Opened|null=null;
            try{
                version=await this.version(item,{rev,n:0});
                if(version.deleted || version.incarnation!==state.base.incarnation || version.kind!==state.base.kind)
                    throw new UnavailableVersion("Pre-delete version belongs to a different item lifetime");
            }
            catch(e){
                if(this.generation!==generation || this.status!=="synced" && this.status!=="daily limit")return;
                if(!(e instanceof UnavailableVersion))throw e;
                version=null;
                this.adapter.problem(item,e);
            }
            if(this.generation!==generation)return;
            await local.revivalVersion(rev,version);
        }
        const intent=await local.prepare();
        const checked=intent&&await local.verify(intent);
        if(checked?.kind==="unfinished" || checked?.kind==="no-room"){
            this.sessions.delete(item+"/"+state.base.incarnation);
            if(checked.kind==="no-room")this.noRoom.add(item);
            await this.storedItem(item,'item/'+JSON.stringify([this.codec.vault,item,state.base.incarnation]));
            this.adapter.problem(item,Error(checked.kind==="no-room"?"no room for this file on this device":"File write unfinished"));
            return;
        }
        await local.dispatch();
        if(recheckUnchanged && checked?.kind==="changed" && intent?.base.kind==="note" &&
            !intent.base.deleted && intent.target===intent.sample.value){
            // An opening editor can briefly disagree and then return to the same observation.
            // Dispatch has consumed the failed verification. Recheck the recovered no-op once.
            const before=intent.sample, live=local.sample();
            if(live.generation===before.generation && live.diskGeneration===before.diskGeneration && live.value===before.value)
                return this.publish(item,false,key,confirmed,fullOp);
        }
        await local.finish();
        await this.adapter.presented?.(item,local);
        // An ACK or our own echo can land between every pair of keystrokes.
        // Finish its projection, but leave new typing on its existing timer.
        // Retries, copies, placement changes and explicit flushes never wait.
        if(confirmed===state.base.op && state.base.last[state.writer]===confirmed &&
            state.base.kind==="note" && !state.base.deleted && this.clocks.get(item)?.wake &&
            !state.attempts?.length && !state.pins.length && !state.placement && !state.replacement &&
            (!state.intent || state.intent.localRecovery && checked?.kind==="installed"))return;
        const ref=state.base.content;
        if(ref && typeof ref!=="string" && this.adapter.readAttachment && (state.intent ||
            ref.stage && (await this.db.keys(this.prefix+"chunk/"+ref.stage+"/")).length))await this.attachmentWritten(item,ref);
        await local.freeze();
        if(rev===undefined && (await local.state()).placement?.fetchRevision!==undefined &&
            (this.status==="synced" || this.status==="daily limit"))return this.publish(item,true,key,confirmed,fullOp);
        if(this.status!=="synced" || this.inflight.has(item) || this.blocked.has(item))return;
        let p=await local.enqueue();
        if(p && p.epoch!==this.keys.epoch){
            await local.retry();await local.freeze();p=await local.enqueue();
        }
        if(!p || !this.connection.canWrite(p.epoch))return;
        // A prepared put must keep its item marked even when the dispatch below
        // fails (a generation change mid-seal, or the connection refusing the
        // frame): with no inbox row, only a marked item is re-examined by the
        // gated sweeps, and the settle clear runs before this pass's tasks.
        this.touchedItems.add(item);
        const generation=this.generation;
        const allowed=()=>this.connection.canSendCheckpointNotes?.()===true;
        const checkpoint=p.head.kind==="note" && allowed();
        try{
            const mode=checkpoint ? (fullOp===p.op ? "checkpoint" : "checkpoint-or-splice") : "legacy";
            let wire=await this.codec.put(p,piece=>this.upload(piece),mode);
            if(generation!==this.generation || !this.connection.canWrite(p.epoch)){
                this.codec.discardNotePut(p.op);
                return;
            }
            if(checkpoint && (!allowed() || !this.codec.canReopenDelta(wire))){
                this.codec.discardNotePut(p.op);
                wire=await this.codec.put(p,piece=>this.upload(piece));
            }
            if(generation===this.generation && this.connection.canWrite(p.epoch) && this.connection.send({t:"put",...wire}))
                this.inflight.set(item,{op:p.op,key:item+"/"+p.inc,delta:this.codec.isCheckpointDelta(wire)});
            else this.codec.discardNotePut(p.op);
        }catch(e){if(e instanceof TooLarge){await this.pauseSize(item);return}throw e}
    }
    // All three entry points use the core's guarded, copy-first replacement.
    async replace(item:string,value:Value,screen:Sample<Value>,op:string,release:VersionKey[]=[]){
        return this.serialize(item,async()=>{
            this.touchedItems.add(item);
            const local=await this.item(item);
            const accepted=await local.replace(value,screen,op,release);
            if(accepted)await this.publish(item);
            return accepted;
        });
    }
    async resolve(item:string,screen:Sample<string>,op:string,range:readonly [number,number]|null,
                  observed:string,choice:string,release:VersionKey[]){
        const result=resolveRange(screen.value,range,observed,choice);
        return result!==null && this.replace(item,result,screen,op,release);
    }
    async restoreVersion(item:string,key:VersionKey,screen:Sample<Value>,op:string){
        const source=await this.version(item,key);
        if(source.deleted || source.content===null)throw Error("Version has no content");
        const target=await (await this.item(item)).state();
        if(source.incarnation!==target.base.incarnation || source.kind!==target.base.kind)throw Error("Version belongs to another item lifetime");
        return this.replace(item,source.content,screen,op);
    }
    private query<T>(key:string,req:Request,consume:(f:Frame)=>{result:T}|undefined):Promise<T> {
        const active=this.requests.get(key);
        if(active)return active as Promise<T>;
        const pending=new Promise<T>((resolve,reject)=>{
            this.waiting.set(key,{reject,accept:f=>{
                try{
                    const end=consume(f);
                    if(end)resolve(end.result);
                }catch(e){
                    reject(e instanceof Error ? e : Object.assign(Error("Invalid Worker response"), {cause:e}));
                }
            }});
            if(!this.connection.send(req))reject(Error("Connection unavailable"));
        }).finally(()=>{this.waiting.delete(key);this.requests.delete(key)});
        this.requests.set(key,pending);
        return pending;
    }
    private chunk(id:string) {
        return this.query("get/"+id,{t:"chunkGet",id},f=>{
            if(f.t==="chunkMissing")throw new UnavailableVersion("Missing chunk");
            if(f.t==="chunk")return {result:f.sealed};
        });
    }
    private async upload(p:{id:string;epoch:number;sealed:Uint8Array}){
        // The current wire has chunkGet and no existence-only request.
        try{
            const existing=await this.chunk(p.id);
            await this.codec.verifyStoredPiece(p.id,p.epoch,existing);
            return;
        }catch(e){if(!(e instanceof UnavailableVersion))throw e}
        return this.query("put/"+p.id,{t:"chunkPut",...p},f=>{
            if(f.t==="chunkAnswer"){reason(f.reason);return {result:undefined}}
        });
    }
    versions(item:string){
        const rows:VersionInfo[]=[];
        // The paging gate: open with the paged request only when the Worker is known to serve it.
        // No hook, an unknown version, or an older one keeps the legacy wire every Worker speaks.
        const worker=this.adapter.workerVersion?.();
        return this.query("versions/"+item,
            worker && workerPages(worker) ? {t:"versionsPage",item,rev:Number.MAX_SAFE_INTEGER,n:Number.MAX_SAFE_INTEGER} : {t:"versions",item},
            f=>{
            if(f.t==="versionInfo")rows.push(f);
            if(f.t==="versionsMore" && !this.connection.send({t:"versionsPage",item,rev:f.rev,n:f.n}))throw Error("Connection unavailable");
            if(f.t==="versionsDone")return {result:rows};
        });
    }
    async version(item:string,key:VersionKey & {reason?:string},live=key.n>0 && (key.reason===undefined || key.reason==="clash"),owner?:symbol){
        const h=await this.query("version/"+[item,key.rev,key.n].join("/"),{t:"version",item,rev:key.rev,n:key.n},f=>{
            if(f.t==="missingVersion")throw new UnavailableVersion("Version unavailable");
            if(f.t==="version")return {result:f.value};
        });
        if(h.item!==item || h.rev!==key.rev)throw new UnavailableVersion("Wrong version coordinates");
        let fetchFailed=false;
        try{
            const open=live?this.openCurrent.bind(this):this.codec.open.bind(this.codec);
            return await open(h,key.n,async n=>{
                try{return await this.chunk(n)}
                catch(e){fetchFailed=!(e instanceof UnavailableVersion);throw e}
            },owner);
        }catch(cause){
            if(fetchFailed || cause instanceof ChunkStoreFailure || cause instanceof TooLarge)throw cause;
            throw new UnavailableVersion("Version cannot be opened: "+String(cause));
        }
    }
    private snapshotRows(request:Extract<Request,{t:"snapshots"}>, remaining:number){
        // The end marker carries no request ID. Serialize all list and page requests.
        return this.serialize("snapshot listing",async()=>{
            const rows:Snapshot[]=[];
            let used=0;
            return this.query("snapshots",request,f=>{
                if(f.t==="snapshot"){
                    used+=f.names.length+128*(f.refs.length+f.chunks.length);
                    if(used>remaining)throw new TooLarge();
                    rows.push(f);
                }
                if(f.t==="snapshotsDone")return {result:rows};
            });
        });
    }
    snapshot(id:string){return this.codec.readSnapshots(open=>this.readSnapshots(open,itemPart(id))).then(rows=>rows[0])}
    snapshots(){return this.codec.readSnapshots(open=>this.readSnapshots(open))}
    private async readSnapshots(open:OpenSnapshot,only?:string){
        const roots=await this.snapshotRows(only?{t:"snapshots",id:only,part:0}:{t:"snapshots"},this.codec.allowance.bytes);
        let retained=roots.reduce((sum,r)=>sum+r.names.length+128*(r.refs.length+r.chunks.length),0);
        const verified=[];
        for(const s of roots){
            try{
                if(s.part!==undefined){
                    if(s.part!==0 || !s.count || s.count<2 || !s.refs.length || s.refs.length>snapshotPageCapacity(s.names,s.chunks))
                        throw Error("Invalid snapshot root");
                    this.codec.allowance.check(retained+128*(s.count-1));
                    for(let part=1;part<s.count;part++){
                        const rows=await this.snapshotRows({t:"snapshots",id:s.id,part},this.codec.allowance.bytes-retained);
                        const page=rows[0];
                        if(rows.length!==1 || !page || page.part!==part || page.count!==s.count ||
                            page.id!==s.id || page.epoch!==s.epoch || page.names.length || page.chunks.length ||
                            !page.refs.length || page.refs.length>SNAPSHOT_PAGE_REFS)
                            throw Error("Incomplete snapshot pointer list");
                        retained+=128*page.refs.length;
                        for(const pointer of page.refs)s.refs.push(pointer);
                    }
                    if(s.refs.some((p,i)=>i>0 && p.item<=s.refs[i-1]!.item))throw Error("Unordered snapshot pointers");
                }
                const names=await open(s,n=>this.chunk(n),retained);
                retained+=names.reduce((n,name)=>n+2*name.length+32,0);
                this.codec.allowance.check(retained);
                verified.push({id:s.id,at:s.at,refs:s.refs,names});
            }catch(e){if(only)throw e;this.adapter.problem(s.id,e)}
        }
        return verified;
    }
    async snapshotPut(refs:{item:string;rev:number}[],input:unknown,id=fresh()) {
        checkNames(input,refs.length);
        let names=input;
        this.codec.allowance.check(refs.length*128+names.reduce((n,name)=>n+name.length*2,0));
        if(this.codec.needsPointerOrder(refs.length,names)){
            const order=refs.map((p,i)=>({p,i})).sort((a,b)=>a.p.item<b.p.item?-1:a.p.item>b.p.item?1:0);
            const source=names;
            names=order.map(e=>source[e.i]!);
            refs=order.map(e=>e.p);
        }
        const key=this.prefix+"snapshot/"+itemPart(id), request=structuredClone({refs,names});
        return this.serialize("snapshot/"+id,async()=>{
            await this.db.update<SnapshotRequest,void>(key,old=>{
                if(old && ("remove" in old || JSON.stringify(old.refs)!==JSON.stringify(refs) || JSON.stringify(old.names)!==JSON.stringify(names)))throw Error("Snapshot ID already pending");
                return {put:old??request,result:undefined};
            });
            return this.finishSnapshot(id);
        });
    }
    private async finishSnapshot(keyId:string,restarted=false):Promise<string> {
        const key=this.prefix+"snapshot/"+keyId;
        const request=await this.db.update<SnapshotRequest,SnapshotRequest|undefined>(key,x=>({result:x}));
        if(!request)return keyId;
        const id=request.id??keyId;
        if("remove" in request){
            await this.query("snapshot/"+id,{t:"snapshotDelete",id},f=>{if(f.t==="snapshotAnswer"){reason(f.reason);return {result:undefined}}});
        }else{
            // Read the exact root. An unreadable published snapshot must retain its ID.
            const [prior]=await this.codec.readSnapshots(open=>this.readSnapshots(open,id));
            if(prior){
                if(prior.id!==id || JSON.stringify(prior.refs)!==JSON.stringify(request.refs) || JSON.stringify(prior.names)!==JSON.stringify(request.names))
                    throw Error("Snapshot ID names a different manifest");
            }else{
                let root=request.root;
                if(!root){
                    const {epoch,names,chunks}=await this.codec.sealSnapshot(id,request.refs,request.names,p=>this.upload(p));
                    const candidate={epoch,names,chunks};
                    root=await this.db.update<SnapshotRequest,typeof candidate>(key,current=>{
                        if(!current || "remove" in current || (current.id??keyId)!==id)throw Error("Snapshot request changed");
                        if(current.root)return {result:current.root};
                        return {put:{...current,root:candidate},result:candidate};
                    });
                }
                let restart=root.epoch!==this.keys.epoch;
                if(!restart){
                    for(const page of snapshotPages({t:"snapshotPut",id,...root},request.refs,request.refs.length)){
                        const send=()=>this.query("snapshot/"+id,page,f=>{
                            if(f.t==="snapshotAnswer")return {result:f.reason};
                        });
                        let result=await send();
                        if(result==="chunk" && page.part!==undefined && page.part>0)throw Error("Unexpected chunk refusal for a pointer page");
                        if(result==="chunk" && root.chunks.length){
                            // Unreferenced pieces may have expired before page zero ever arrived.
                            // Refill them from durable names and resend the original sealed root.
                            const filled=await this.codec.sealSnapshot(id,request.refs,request.names,p=>this.upload(p));
                            if(filled.epoch!==root.epoch || JSON.stringify(filled.chunks)!==JSON.stringify(root.chunks))
                                throw Error("Snapshot piece coordinates changed during retry");
                            result=await send();
                        }
                        if(result==="part" || result==="id"){restart=true;break}
                        reason(result);
                    }
                }
                if(restart){
                    if(restarted)throw Error("Snapshot staging changed again");
                    // Last-close cleanup can reserve an abandoned ID. A new cut
                    // revalidates all original pointers. It never deletes a published root.
                    const [published]=await this.codec.readSnapshots(open=>this.readSnapshots(open,id));
                    if(!published){
                        await this.db.update<SnapshotRequest,void>(key,current=>{
                            if(!current || "remove" in current || (current.id??keyId)!==id)throw Error("Snapshot request changed");
                            return {put:{refs:current.refs,names:current.names,id:fresh()},result:undefined};
                        });
                    }
                    return this.finishSnapshot(keyId,true);
                }
            }
        }
        await this.db.update<SnapshotRequest,void>(key,current=>{
            if(!current || (current.id??keyId)!==id || ("remove" in current)!==("remove" in request))return {result:undefined};
            return {remove:true,result:undefined};
        });
        return id;
    }
    async snapshotDelete(id:string){
        return this.serialize("snapshot/"+itemPart(id),async()=>{
            await this.db.update<SnapshotRequest,void>(this.prefix+"snapshot/"+id,old=>({put:{remove:true,id:old?.id},result:undefined}));
            await this.finishSnapshot(id);
        });
    }
    snapshotDayCached(day:number){
        return this.db.update<SnapshotDays,boolean>(this.prefix+"snapshot-days",old=>({result:!!old?.days.includes(day)}));
    }
    snapshotDayDone(day:number){
        return this.db.update<SnapshotDays,void>(this.prefix+"snapshot-days",old=>({
            put:{days:[day,...(old?.days??[]).filter(d=>d!==day)].sort((a,b)=>b-a).slice(0,31)},result:undefined}));
    }
    async relay(item:string,value:unknown){
        const envelope={session:this.screen,order:++this.relayOrder,expires:Date.now()+LIVE_MS,value};
        const sealed=await this.codec.sealRelay(item,envelope);
        return this.connection.send({t:"relay",item,sealed});
    }
    private presence(item:string,ask:boolean) {
        const open=this.focused.has(item);
        if(open)this.announced.set(item,Date.now());else this.announced.delete(item);
        this.schedulePresence();
        return this.relay(item,{type:"presence",screen:this.screen,open,ask,...(open && this.adapter.presenceDetails?.(item))});
    }
    private clearPresenceWake(){
        if(this.presenceWake)window.clearTimeout(this.presenceWake.id);
        this.presenceWake=undefined;
    }
    private schedulePresence(){
        const now=Date.now();
        let at=Infinity;
        for(const [item,peers] of this.peers){
            for(const [id,peer] of peers){
                if(peer.expires<=now)peers.delete(id);
                else at=Math.min(at,peer.expires);
            }
            if(!peers.size)this.peers.delete(item);
            else if(this.focused.has(item))at=Math.min(at,(this.announced.get(item)??now)+PRESENCE_RENEW_MS);
        }
        if(this.presenceWake?.at===at)return;
        this.clearPresenceWake();
        if(Number.isFinite(at))this.presenceWake={at,id:window.setTimeout(()=>{
            this.presenceWake=undefined;
            const now=Date.now();
            for(const item of this.focused)
                if(now-(this.announced.get(item)??now)>=PRESENCE_RENEW_MS && this.present(item).length)
                    void this.presence(item,false).catch(error=>this.adapter.problem(item,error));
            this.schedulePresence();
        },Math.max(0,at-now))};
    }
    async focusItems(items:Set<string>){
        const request=this.focusRequest=Symbol();
        for(const item of this.focused)if(!items.has(item)){
            try{await this.focus(item,false)}finally{await this.flush(item)}
            if(this.focusRequest!==request)return;
        }
        for(const item of items)if(!this.focused.has(item)){
            await this.focus(item,true);
            if(this.focusRequest!==request)return;
        }
    }
    async focus(item:string,open:boolean){
        if(open)this.focused.add(item);
        else{
            this.focused.delete(item);
            this.peers.delete(item);
            this.recoveryAsked.delete(item);
        }
        await this.presence(item,open);
    }
    private async incomingRelay(item:string,bytes:Uint8Array) {
        const generation=this.generation,epoch=this.keys.epoch;
        const frame=await this.codec.openRelay(item,bytes);
        const now=Date.now();
        if(generation!==this.generation || epoch!==this.keys.epoch || !frame || typeof frame!=="object" ||
            !("session" in frame) || !("order" in frame) || !("expires" in frame) ||
            typeof frame.session!=="string" || !/^[a-f0-9]{32}$/.test(frame.session) ||
            !offset(frame.order) || frame.order<=0 || !offset(frame.expires) ||
            frame.expires<=now || frame.expires>now+LIVE_MS)return;
        const value="value" in frame ? frame.value : undefined;
        const isPresence=!!value && typeof value==="object" && "type" in value && value.type==="presence";
        const isEditorFrame=value && typeof value==="object" && ("insert" in value || "block" in value);
        if(frame.session===this.screen || isPresence && (!("screen" in value) || value.screen!==frame.session))return;
        // Every frame accepted by a previous receiver expires by this boundary.
        if(frame.expires<=this.receiverStart+LIVE_MS || (this.live.get(frame.session)?.order??0)>=frame.order)return;
        const peers=this.peers.get(item), known=peers?.get(frame.session);
        let presence: {open:boolean;ask:boolean}|undefined;
        if(isPresence){
            if(!("open" in value) || typeof value.open!=="boolean" || !("ask" in value) || typeof value.ask!=="boolean")throw Error("Invalid presence");
            presence={open:value.open,ask:value.ask};
        }else if(isEditorFrame){
            if(!this.focused.has(item) || !liveActivity(value,frame.session))return;
            if(!known || known.expires<=now){
                // Probe at the existing renewal cadence. Only presence can admit a session.
                if(now-(this.recoveryAsked.get(item)??-Infinity)>=PRESENCE_RENEW_MS){
                    this.recoveryAsked.set(item,now);
                    await this.presence(item,true);
                }
                return;
            }
        }
        for(const [session,last] of this.live)if(last.expires<=now)this.live.delete(session);
        this.live.set(frame.session,{order:frame.order,expires:now+LIVE_MS});
        const presenceExpires=frame.expires-LIVE_MS+PRESENCE_MS;
        if(presence){
            if(presence.open && this.focused.has(item)){
                const active=peers??new Map<string,PresentPeer>();
                if(![...active.values()].some(peer=>peer.expires>now))this.announced.set(item,now);
                active.set(frame.session,{expires:presenceExpires,liveUntil:frame.expires});
                this.peers.set(item,active);
            }else peers?.delete(frame.session);
            this.schedulePresence();
        }else if(isEditorFrame && known){
            known.expires=presenceExpires;
            known.liveUntil=frame.expires;
        }
        if(presence || isEditorFrame)this.scheduleTick(item);
        try{
            this.adapter.relay?.(item,value,{session:frame.session,order:frame.order,expires:frame.expires,presenceExpires});
        }finally{
            if(presence?.open && presence.ask && this.focused.has(item))await this.presence(item,false);
        }
    }
    dirty(item:string,current?:()=>boolean){
        const edit:EditSchedule=this.clocks.get(item)??{clock:new FlushClock(Date.now)};
        edit.current=current;
        edit.clock.dirty();
        this.clocks.set(item,edit);
    }
    private cancelTick(edit:EditSchedule){
        if(edit.wake)window.clearTimeout(edit.wake.id);
        edit.wake=undefined;
    }
    private scheduleTick(item:string,recheck=false){
        const edit=this.clocks.get(item);
        if(!edit || this.status!=="synced" || this.transportScope.signal.aborted)return false;
        const now=Date.now();
        const active=this.focused.has(item) && [...this.peers.get(item)?.values()??[]].some(peer=>peer.liveUntil>now);
        const at=edit.clock.deadline(active);
        if(at===undefined || recheck && at<=now)return false;
        // Keep an earlier wake and recheck then. A peer can shorten the
        // cooldown; expiry, more typing or a slow item queue can change it again.
        if(edit.wake && edit.wake.at<=at)return true;
        this.cancelTick(edit);
        const wake:EditWake={at,id:window.setTimeout(()=>{
            this.observe(item,this.runFlush(item,wake));
        },Math.max(0,at-now))};
        edit.wake=wake;
        return true;
    }
    async tick(item:string){this.scheduleTick(item)}
}
type SnapshotRequest={id?:string;refs:{item:string;rev:number}[];names:unknown;root?:{epoch:number;chunks:string[];names:Uint8Array}}|{remove:true;id?:string};
// The days this device already snapshotted, newest first, at most 31: the cheap answer to "already snapshotted today?".
type SnapshotDays={days:number[]};
