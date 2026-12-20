import {Component,TFile,TFolder,editorInfoField,type App,type TAbstractFile} from 'obsidian';
import {FILE_BYTES} from '../../server/src/itemsHistory';
import {hex,sha256} from '../../protocol/ownsync';
import {Transaction,type Text} from '@codemirror/state';
import {EditorView,ViewPlugin} from '@codemirror/view';
import {VaultClient,type VaultAdapter} from './engine/client/vault';
import type {NoteResidency} from './engine/client/localItem';
import {publishInventory} from './engine/client/inventory';
import {ClientDatabase} from './engine/client/database';
import {OpenBudget,TooLarge,checkPath,validVaultPath,type Opened,type Value,type Attachment} from './engine/client/seal';
import {storedPath,type Projection,type State} from './engine/item';
import type {VaultKeys} from './keys';
import {Files,ProjectionPort,inspectPath,failed,type Install} from './adapter/files';
import {VaultInventory,vaultPathIncluded} from './adapter/inventory';
import {StartupEditors,noteEditors,openNotePaths,hasOpenNote,hasReadingView,editNote} from './adapter/editor';
import {TypingCopy,TypingStore} from './adapter/typingCopy';
import {markdownStrategy} from './merge/markdown';
import {createLiveLetters,createLiveSession,type LiveEditFrame,type ParagraphFrame} from './ui/live';
import {keepBoth} from './merge/attachments';
import {conflictName} from './core/places';
import type {WaitingItem} from './ui/status';

const equal=(a:Value,b:Value)=>typeof a==='string'||typeof b==='string'?a===b:a.hash===b.hash&&a.size===b.size;
const mergeValues=(b:Value,m:Value,r:Value)=>typeof b==='string'&&typeof m==='string'&&typeof r==='string'
    ?markdownStrategy(b,m,r):keepBoth(b,m,r);
// Charge UTF-16 bytes. Visible editors and private work keep their exact observations.
const WARM_NOTE_BYTES=2<<20, WARM_NOTES=1024;
type UI=Pick<VaultAdapter,'status'|'problem'|'itemStatus'> & {
    deviceName():string;
    notice(n:NonNullable<State<Opened,Value>['notices']>[number]):Promise<void>;
    changed?(item:string,state:State<Opened,Value>):void;
    durability(error:unknown):void;
};
class EnrollmentDeferred extends Error {}
type Location={path:string|null;disk:Value|undefined;generation:number;diskGeneration:number;item:string;inc:string;kind:string;view?:EditorView;
    cold?:{op:string;rev:number;path:string}; waking?:Promise<void>; warmBytes?:number;
    // At most the latest verified document for this location, until its host
    // report, a guarded disk installation, a newer editor or a binding change.
    pendingEditor?:{file:TFile;doc:Text};
    typedFrom?:number;moving?:{file:TFile;path:string}};
// Stored paths reserved by an attach that has yet to read their file.
const unread=new WeakSet<Location>();
export class VaultSession extends Component {
    readonly client:VaultClient;
    readonly live:ReturnType<typeof createLiveLetters>;
    private paths=new Map<string,Location>();
    // Shadow indexes of paths and loc.disk: every mutation must maintain them (see move and setDisk).
    private byItem=new Map<string,string>();
    private byDisk=new Map<string,string>();
    private warmNoteBytes=0;
    private warmNotes=0;
    private files:Files;
    private inventory:VaultInventory;
    private buffered:(()=>Promise<void>)[]|undefined=[];
    private startupEditors?:StartupEditors;
    private focusBurst?:{path?:string;again:boolean};
    private closed=false;
    private joining=false;
    private undurable=new Set<string|TypingCopy>();
    private writes=new Set<Promise<void>>();
    // editorInfoField.file is a live getter, even on a transaction's startState.
    // Keep the document's owner across startup, path changes and CM setState.
    private documents=new WeakMap<EditorView,{
        file:TFile|null;doc:Text;baseline:Text;pending:boolean;warming?:boolean;
        startupEdit?:{file:TFile;path:string}|null;
        watch?:{location:Location;copy:TypingCopy;verified:boolean};
    }>();
    // The Worker's own release, as the latest names reply reported it; the versions paging gate reads it.
    private storedWorkerVersion?: string;
    rememberWorkerVersion(worker: string | undefined) {
        this.storedWorkerVersion = worker;
        this.client.connection.reportStatus();
    }
    constructor(private app:App,host:string,keys:VaultKeys,private db:ClientDatabase,private typing:TypingStore,
        device:string,private budget:OpenBudget,private ui:UI,owner?:Uint8Array,private limits?:{attachments:boolean;maxBytes:number},version=""){
        super();
        this.files=new Files(app);
        this.inventory=new VaultInventory(app.vault,path=>this.included(path));
        this.client=new VaultClient(host,keys,db,{
            publishInventory:(prefix,signal)=>publishInventory(db,prefix,host,keys,this.client.connection,budget,signal),
            workerVersion:()=>this.storedWorkerVersion,
            status:s=>ui.status(s),problem:(i,e)=>ui.problem(i,e),itemStatus:(i,s)=>ui.itemStatus?.(i,s),
            accept:head=>this.checkAttachment(head.kind,typeof head.content==='object' && head.content?head.content.size:0),
            presenceDetails:id=>{
                const path=this.pathOf(id),name=ui.deviceName();
                if(!path)return {name};
                const views=[...noteEditors(this.app,path)];
                const view=views.find(view=>view.hasFocus)??views[0];
                return {name,position:view ? this.live.presenceCursor(view) : {cursor:null}};
            },
            relay:(id,value,delivery)=>{
                const path=this.pathOf(id);if(!path||!value||typeof value!=='object')return;
                for(const view of noteEditors(this.app,path)){
                    if(!view.state.field(this.live.field,false))continue;
                    this.live.setPresent(view,this.client.present(id));
                    if('type' in value && value.type==='presence' && 'open' in value && typeof value.open==='boolean'){
                        const presence=value as {open:boolean;name?:unknown;position?:unknown};
                        this.live.receivePresence(view,{open:presence.open,name:presence.name,position:presence.position,session:delivery.session},delivery.presenceExpires,delivery.expires);
                    }else if('baseRev' in value && 'n' in value && 'session' in value && value.session===delivery.session){
                        if('insert' in value)this.live.receiveEdit(view,value as LiveEditFrame,delivery.expires,delivery.presenceExpires);
                        else if('block' in value)this.live.receiveParagraph(view,value as ParagraphFrame,delivery.expires,delivery.presenceExpires);
                    }
                }
            },
            attach:(head,_read,stored,lock,shared)=>this.attach(head,stored,lock,shared),
            pathExists:path=>this.app.vault.adapter.exists(path),
            // A missing stat alone may hide a native write or a still-open file.
            upgradePathAbsent:async path=>this.included(path) && await this.absent(path) && !this.closed &&
                !this.paths.has(path) && this.app.vault.getFileByPath(path)===null && !hasOpenNote(this.app,path),
            ownsPath:(path,item,inc)=>{
                const loc=this.paths.get(path);
                return loc?.item===item && loc.inc===inc && this.byItem.get(item)===path;
            },
            startupEdit:(path,base,disk)=>{
                const file=this.app.vault.getFileByPath(path);
                if(!file || this.closed || !this.buffered)return false;
                const views=noteEditors(this.app,path);
                if(views.size!==1)return false;
                const [view]=views;
                if(!view)return false;
                const owner=this.documents.get(view);
                return owner?.startupEdit?.file===file && owner.startupEdit.path===path && owner.file===file &&
                    view.state.field(editorInfoField,false)?.file===file && owner.doc===view.state.doc &&
                    owner.baseline.toString()===base && owner.doc.toString()===disk;
            },
            settledFile:(path,text)=>{
                const file=this.app.vault.getFileByPath(path);
                // UTF-8 needs at most three bytes for each UTF-16 unit.
                return !!file && !this.paths.has(path) && file.stat.size<=text.length*3;
            },
            readAttachment:async ref=>{
                const cached=this.byDisk.get(`${ref.hash}:${ref.size}`);
                if(cached!==undefined){
                    const loc=this.paths.get(cached);
                    if(loc?.path&&loc.disk&&equal(loc.disk,ref)&&(await this.app.vault.adapter.stat(loc.path))?.size===ref.size){
                        this.budget.check(ref.size);
                        return this.files.read(loc.path);
                    }
                }
                return this.scanForAttachment(ref);
            },
            committed:(item,error)=>{
                this.committed(item,error);
            },
            presented:async(_item,local)=>{
                const state=await local.state(),notices=state.notices??[];
                this.syncViews(state);ui.changed?.(_item,state);
                for(const notice of notices)await ui.notice(notice);
                for(const op of new Set(notices.map(n=>n.op)))if(!this.closed)await local.acknowledgeNotice(op);
            }
        },device,budget,owner,version);
        const send=(frame:unknown,view:EditorView)=>{
            const loc=this.documents.get(view)?.watch?.location;
            if(loc && !this.closed && view.state.field(editorInfoField,false)?.file?.path===loc.path)
                this.event(async()=>{await this.client.relay(loc.item,frame)});
        };
        this.live=createLiveLetters({
            baseRev:'',session:createLiveSession(this.client.sessionId),onSendEdit:send,onSendParagraph:send,
            deviceName:()=>ui.deviceName(),notePath:state=>state.field(editorInfoField,false)?.file?.path
        });
    }
    private syncViews(state:State<Opened,Value>){
        const h=state.base,path=this.pathOf(h.item);
        if(!path || typeof h.content!=='string' || state.intent && !state.intent.installed)return;
        for(const view of noteEditors(this.app,path)){
            const shown=view.state.field(this.live.field,false);
            if(shown && shown.rev!==h.op){
                this.live.setBase(view,{baseRev:h.op,baseText:h.content});
                this.live.setPresent(view,this.client.present(h.item));
            }
        }
    }
    async ids(){
        const ids:string[]=[];
        for(const id of await this.client.itemIds())
            if(await this.client.itemStatus(id)!=='too large for this device')ids.push(id);
        return ids;
    }
    review(item:string){return this.client.review(item)}
    quarantined(){return this.client.quarantinedDeliveries()}
    recoverQuarantined(item:string,seq:number){return this.client.recoverUnreadable(item,seq)}
    dropQuarantined(item:string,seq:number){return this.client.dropQuarantined(item,seq)}
    displayedNotes(){return [...this.paths.values()].filter(loc=>loc.kind==='note'&&loc.path).map(loc=>loc.path!)}
    savedTypingCopies(){return this.typing.savedCopies()}
    discardTyping(offer:Parameters<TypingStore['discard']>[0]){return this.typing.discard(offer)}
    absent(path:string){return inspectPath(this.app.vault.adapter,path).then(condition=>condition==='missing')}
    itemAt(path:string){return this.paths.get(path)?.item}
    pathOf(item:string){return this.byItem.get(item)}
    private localLimit(f:TFile){
        if(f.extension.toLowerCase()==='md')return;
        if(this.limits?.attachments===false)return 'Attachments are switched off on this device. It stays here.';
        const limit=Math.min(FILE_BYTES,this.limits?.maxBytes??Infinity,Math.floor(this.budget.bytes/2));
        if(f.stat.size>limit)return `Too large to sync from this device (${f.stat.size.toLocaleString()} bytes; this device's limit is ${limit.toLocaleString()} bytes). It stays here.`;
    }
    localWaiting(){
        const waiting:WaitingItem[]=[];
        for(const f of this.inventory.files()){
            const path=f.path;
            if(this.itemAt(path)||!this.included(path)||this.limits?.attachments===false && f.extension.toLowerCase()!=='md')continue;
            if(!validVaultPath(path))waiting.push({id:path,name:path,sinceLabel:'',reason:'unsupported name'});
            else {
                const detail=this.localLimit(f);
                if(detail)waiting.push({id:path,name:path,sinceLabel:'',reason:'too large',detail});
            }
        }
        return waiting;
    }
    private checkAttachment(kind:string,size:number){
        if(kind==='attachment' && this.limits && (!this.limits.attachments || size>this.limits.maxBytes))throw new TooLarge();
    }
    private included(path:string){
        return vaultPathIncluded(this.app.vault.configDir,path);
    }
    private detach(item:string){
        const previous=this.byItem.get(item);
        if(!previous)return;
        const owner=this.paths.get(previous);
        if(owner?.item===item)this.move(owner,null);
        else{
            // An inconsistent reverse lookup must never evict another item.
            this.byItem.delete(item);
            for(const old of this.paths.values())if(old.item===item)this.move(old,null);
        }
    }
    private move(loc:Location,path:string|null){
        loc.moving=undefined;
        loc.typedFrom=undefined;
        if(!path){
            loc.pendingEditor=undefined;
            this.releaseWarmBytes(loc);
        }
        if(loc.path && this.paths.get(loc.path)===loc){
            this.unindex(loc);
            this.paths.delete(loc.path);
        }
        if(path){
            // A cached incarnation can project without reattaching. Only one
            // path may route saves through client.item(id) at a time.
            this.detach(loc.item);
            this.paths.set(path,loc);
        }
        loc.path=path;
        this.index(loc);
    }
    private index(loc:Location){
        if(!loc.path)return;
        this.byItem.set(loc.item,loc.path);
        if(typeof loc.disk==='object')this.byDisk.set(`${loc.disk.hash}:${loc.disk.size}`,loc.path);
    }
    private unindex(loc:Location){
        if(this.byItem.get(loc.item)===loc.path)this.byItem.delete(loc.item);
        if(loc.path&&typeof loc.disk==='object'&&this.byDisk.get(`${loc.disk.hash}:${loc.disk.size}`)===loc.path)
            this.byDisk.delete(`${loc.disk.hash}:${loc.disk.size}`);
    }
    private releaseWarmBytes(loc:Location){
        if(loc.warmBytes!==undefined){
            this.warmNoteBytes-=loc.warmBytes;this.warmNotes--;loc.warmBytes=undefined;
        }
    }
    private setDisk(loc:Location,disk:Value|undefined){
        this.releaseWarmBytes(loc);
        if(loc.path&&typeof loc.disk==='object'&&this.byDisk.get(`${loc.disk.hash}:${loc.disk.size}`)===loc.path)
            this.byDisk.delete(`${loc.disk.hash}:${loc.disk.size}`);
        loc.disk=disk;
        loc.cold=undefined;
        if(loc.path&&typeof disk==='object')this.byDisk.set(`${disk.hash}:${disk.size}`,loc.path);
    }
    private sample(loc:Location,baseline?:string){
        if(loc.cold && baseline===undefined)throw Error('Note observation needs its durable base');
        // A native rename can move the editor before its queued placement runs.
        // Sample that editor so outsideSave can preserve both versions.
        const moved=loc.moving;
        const path=moved && moved.file.path===moved.path && !this.paths.has(moved.path) &&
            this.app.vault.getFileByPath(moved.path)===moved.file ? moved.path : loc.path;
        const views=path && loc.kind==='note' && this.startupEditors?.mayHave(this.app,path)!==false
            ?noteEditors(this.app,path):undefined;
        if(loc.typedFrom!==undefined && (views?.size!==1 || !loc.view || !views.has(loc.view)))loc.typedFrom=undefined;
        let cm=loc.view && views?.has(loc.view)?loc.view:views?.values().next().value;
        // A tab can switch while its modify event waits behind this very flush.
        // The leaf and the editor's file getter can change in different turns.
        const pending=loc.pendingEditor;
        if(pending){
            const file=pending.file;
            if(!loc.path || this.paths.get(loc.path)!==loc ||
                this.app.vault.getFileByPath(file.path)!==file || file.path!==loc.path && this.paths.has(file.path))
                loc.pendingEditor=undefined;
            else if(cm){
                if(cm.state.field(editorInfoField,false)?.file!==file)
                    cm=[...views!].find(view=>view.state.field(editorInfoField,false)?.file===file);
                // A live document takes precedence. Never resurrect an earlier
                // snapshot after a reload or a new editor has taken over.
                if(cm && cm.state.doc!==pending.doc)loc.pendingEditor=undefined;
            }
        }
        const text=(cm?.state.doc??loc.pendingEditor?.doc)?.toString();
        // Undo can leave nothing for Obsidian to write on close. While the
        // editor is open a delayed save may still move disk away from it.
        if(!cm && loc.pendingEditor && text===loc.disk)loc.pendingEditor=undefined;
        return {value:text??loc.disk??baseline??(loc.kind==='note'?'':this.client.emptyAttachment()),
            generation:loc.generation,diskGeneration:loc.diskGeneration};
    }
    private openingReads:((lock:symbol)=>Promise<void>)[]=[];
    /** Startup attaches several notes at once. Reads waiting for the budget share its next
     * delivery. The caller bounds how many, and each reserves its memory until all end. */
    private readTogether(path:string):Promise<Value|undefined>{
        return new Promise((resolve,reject)=>{
            this.openingReads.push(async lock=>{
                try{resolve(await this.read(path,'note',lock,undefined,false,true))}
                catch(error){reject(error instanceof Error?error:Error(String(error)))}
            });
            if(this.openingReads.length===1)void this.budget.delivery(lock=>{
                const reads=this.openingReads;
                this.openingReads=[];
                return Promise.all(reads.map(read=>read(lock)));
            });
        });
    }
    private read(path:string,kind:string,owner?:symbol,expected?:Value|null,matchOnly=false,shared=false):Promise<Value|undefined>{
        checkPath(path);
        if(!this.included(path))throw Error('Unavailable vault path');
        return this.budget.delivery(async lock=>{
            const stat=await this.app.vault.adapter.stat(path);
            if(!stat)return;
            if(stat.type!=='file')throw Error('Occupied by a folder: '+path);
            if(matchOnly && expected && typeof expected!=='string' && stat.size!==expected.size)return;
            this.checkAttachment(kind,stat.size);
            const need=stat.size*(kind==='note'?3:2);
            if(shared)this.budget.retain(lock,need);
            else this.budget.check(need);
            const bytes=await this.files.read(path);
            if(kind==='note')return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
            if(expected && typeof expected!=='string' && expected.size===bytes.length &&
                hex(await sha256(bytes))===expected.hash)return expected;
            if(!matchOnly)return this.client.codec.stageAttachment(bytes,lock);
        },owner);
    }
    // Fallback for readAttachment when the byDisk shadow is stale or misses; a hit here
    // means shadow maintenance has a bug — fix the maintenance, never delete this scan.
    private async scanForAttachment(ref:Attachment){
        for(const loc of this.paths.values()){
            if(!loc.path||!loc.disk||!equal(loc.disk,ref))continue;
            if((await this.app.vault.adapter.stat(loc.path))?.size!==ref.size)continue;
            this.budget.check(ref.size);
            return this.files.read(loc.path);
        }
    }
    private async parent(path:string){
        const split=path.lastIndexOf('/');
        if(split<0)return;
        const folder=path.slice(0,split);
        if(!this.app.vault.getFolderByPath(folder))await this.app.vault.createFolder(folder);
    }
    private async joinCandidate(h:Opened,loc:Location,owner?:symbol){
        const {path,content}=h,{vault}=this.app;
        if(!this.joining || !h.rev || h.deleted || !path || content===null || !this.included(path) || this.paths.has(path))return;
        const file=vault.getFileByPath(path);
        if(!file || (file.extension.toLowerCase()==='md')!==(h.kind==='note'))return;
        const {mtime,size}=file.stat;
        const before=await vault.adapter.stat(path);
        if(before?.type!=='file')return;
        const disk=await this.read(path,h.kind,owner,content,true);
        const after=await vault.adapter.stat(path);
        if(!after || after.type!=='file' || before.mtime!==after.mtime || before.size!==after.size ||
            disk===undefined || !equal(disk,content))return;
        return ()=>{
            if(!this.joining || this.closed || this.paths.has(path) || vault.getFileByPath(path)!==file ||
                file.stat.mtime!==mtime || file.stat.size!==size)return;
            if(typeof disk==='string' && [...noteEditors(this.app,path)].some(view=>view.state.doc.toString()!==disk))return;
            this.move(loc,path);this.setDisk(loc,disk);
            return disk;
        };
    }
    private async attach(h:Opened,stored?:State<Opened,Value>,owner?:symbol,shared=false){
        this.checkAttachment(h.kind,typeof h.content==='object' && h.content?h.content.size:0);
        const q=stored?.intent;
        let path=stored?storedPath(stored):h.rev===0?h.path:null;
        if(stored && !stored.placement?.deleted && !stored.placement?.revival && q && !q.installed && !q.base.deleted && q.base.path && q.base.path!==path){
            const dest=await this.read(q.base.path,h.kind,owner,q.target);
            if(dest!==undefined && equal(dest,q.target))path=q.base.path;
        }
        if(path && !this.included(path))throw Error('Unavailable vault path');
        const loc:Location={item:h.item,inc:h.incarnation,kind:h.kind,path:null,disk:undefined,generation:0,diskGeneration:0};
        // A reopened port replaces its previous path binding.
        this.detach(h.item);
        if(path && this.paths.has(path))throw Error('Occupied path: '+path);
        if(stored)this.move(loc,path??null);
        const localNote=!stored && !h.rev && h.kind==='note' ? path : null;
        const file=localNote && this.app.vault.getFileByPath(localNote);
        const expected=stored?.disk??stored?.base.content;
        const alone=()=>path?this.read(path,h.kind,owner,expected):Promise.resolve(undefined);
        // Siblings can exhaust a shared delivery. Read again alone, still holding this
        // reservation and any editor bound to it, before judging the file itself.
        if(stored && path)unread.add(loc);
        let disk:Value|undefined;
        try{disk=await (shared && path?this.readTogether(path).catch(alone):alone())}
        finally{unread.delete(loc)}
        // A later open may have replaced this reservation while the read was pending.
        if(path && stored && this.paths.get(path)!==loc)throw Error('Path changed during open: '+path);
        this.setDisk(loc,disk);
        // A native save retries enrollment. Bind only when startup can see that same text.
        const bind=localNote ? ()=>{
            if(this.closed || this.paths.has(localNote) || this.byItem.has(h.item) || !file || this.app.vault.getFileByPath(localNote)!==file ||
                disk===undefined || [...noteEditors(this.app,localNote)].some(view=>view.state.doc.toString()!==disk))
                throw new EnrollmentDeferred();
            this.move(loc,localNote);
        }:undefined;
        if(!stored && !bind && path){
            if(this.paths.has(path) || this.byItem.has(h.item))throw Error('Path changed during open: '+path);
            this.move(loc,path);
        }
        const join=stored?undefined:await this.joinCandidate(h,loc,owner).catch(()=>undefined);
        return {disk,path:loc.path,...this.ports(loc),join,bind,unbind:join||bind?()=>this.move(loc,null):undefined,merge:mergeValues};
    }
    // Long-lived ports close over the location only. The attach frame also holds
    // the input row, disk observation, and any pending join or recovery operands.
    private ports(loc:Location){
        const adapter=new ProjectionPort<Opened,Value>(()=>this.sample(loc),(original,rejected)=>
            conflictName(rejected??original??'Recovered',loc.item),intent=>this.write(loc,intent),equal);
        if(loc.kind!=='note')return {adapter};
        const baseText=(row:State<Opened,Value>)=>{
            const b=row.base,cold=loc.cold;
            if(!cold || b.vault!==this.client.codec.vault || b.kind!=='note' ||
                b.item!==loc.item || b.incarnation!==loc.inc || b.op!==cold.op ||
                b.rev!==cold.rev || b.path!==cold.path || b.deleted || typeof b.content!=='string')
                throw Error('Stored note changed while inactive');
            return b.content;
        };
        const residency:NoteResidency<Opened,Value>={
            cold:()=>!!loc.cold,
            restore:row=>{if(loc.cold)this.setDisk(loc,baseText(row))},
            sample:row=>this.sample(loc,baseText(row)),
            settled:row=>{
                this.releaseWarmBytes(loc);
                const b=row.base,path=loc.path;
                if(!path || b.path!==path || b.deleted || !b.rev || typeof b.content!=='string' ||
                    this.paths.get(path)!==loc || loc.disk!==b.content || loc.pendingEditor || loc.view || loc.waking ||
                    row.dirty || row.intent || row.placement || row.replacement || row.mine!==undefined ||
                    row.disk!==undefined || row.pins.length || row.attempts?.length || row.notices?.length)return;
                const bytes=2*b.content.length;
                if(this.warmNotes<WARM_NOTES && this.warmNoteBytes+bytes<=WARM_NOTE_BYTES){
                    this.warmNoteBytes+=bytes;this.warmNotes++;loc.warmBytes=bytes;return;
                }
                if(this.startupEditors?.mayHave(this.app,path)!==false && hasOpenNote(this.app,path))return;
                loc.cold={op:b.op,rev:b.rev,path};
                loc.disk=undefined;
            }
        };
        return {adapter,residency};
    }
    private async write(loc:Location,q:Projection<Opened,Value>):Promise<Install>{
        const {vault}=this.app,from=loc.path,to=q.base.path;
        if(to){checkPath(to);if(!this.included(to))return {kind:'blocked',reason:'Excluded target'}}
        if(from && loc.kind==='note' && hasReadingView(this.app,from))return {kind:'blocked',reason:'Open reading view'};
        const current=from?vault.getFileByPath(from):null;
        const same=()=>{
            if(!equal(this.sample(loc).value,q.sample.value))return false;
            if(!from||loc.kind!=='note'||!hasOpenNote(this.app,from))return true;
            const views=noteEditors(this.app,from);
            return views.size>0 && [...views].every(view=>view.state.doc.toString()===q.sample.value);
        };
        if(current && from && (q.base.deleted || from!==to)){
            const disk=await this.read(from,loc.kind,undefined,q.sample.value);
            if(disk===undefined||!equal(disk,q.sample.value)||!same()||current.path!==from){
                this.setDisk(loc,disk);loc.diskGeneration++;return {kind:'changed'};
            }
            if(q.base.deleted){
                try{await this.app.fileManager.trashFile(current)}catch(error){return failed(error,true)}
                if(await inspectPath(vault.adapter,from)!=='missing')return {kind:'unfinished',reopen:true,reason:'Delete incomplete'};
                this.move(loc,null);this.setDisk(loc,undefined);loc.generation++;return {kind:'installed'};
            }
            if(!to||await vault.adapter.exists(to))return {kind:'blocked',reason:'Occupied destination'};
            await this.parent(to);
            if(!same()||current.path!==from)return {kind:'changed'};
            try{await vault.rename(current,to)}catch(error){return failed(error,true)}
            this.move(loc,to);
            this.event(()=>this.client.resumePending());
        }
        if(q.base.deleted){
            if(from && await inspectPath(vault.adapter,from)!=='missing')return {kind:'blocked',reason:'Unconfirmed deletion'};
            this.move(loc,null);this.setDisk(loc,undefined);return {kind:'installed'};
        }
        if(!to)throw Error('Missing target path');
        let file=vault.getFileByPath(to);
        if(!file){
            await this.parent(to);
            if(await vault.adapter.exists(to)||!same())return {kind:'changed'};
            const previous=loc.path;
            try{
                if(typeof q.target==='string'){
                    this.move(loc,to);file=await vault.create(to,q.target);
                }else{
                    const target=q.target;
                    file=await this.budget.delivery(async owner=>{
                        const bytes=await this.client.codec.attachment(target,owner);
                        if(await vault.adapter.exists(to)||!same())return null;
                        this.move(loc,to);
                        const data=bytes.buffer instanceof ArrayBuffer && !bytes.byteOffset && bytes.byteLength===bytes.buffer.byteLength
                            ?bytes.buffer:Uint8Array.from(bytes).buffer;
                        return vault.createBinary(to,data);
                    });
                    if(!file)return {kind:'changed'};
                }
            }catch(error){
                this.move(loc,previous);
                if((error as NodeJS.ErrnoException)?.code==='EEXIST' || error instanceof Error && error.message==='File already exists.')
                    return {kind:'blocked',reason:'Occupied destination'};
                return failed(error,true);
            }
        }else if(loc.path!==to)return {kind:'blocked',reason:'Occupied destination'};
        else if(loc.disk===undefined){
            const actual=await this.read(to,loc.kind,undefined,q.target);
            if(actual!==undefined&&!equal(actual,q.target)){
                this.move(loc,null);
                await this.enroll(file);
                return {kind:'blocked',reason:'Occupied destination'};
            }
        }
        let result:Install;
        if(typeof q.target==='string' && typeof q.sample.value==='string'){
            if(hasOpenNote(this.app,to)){
                const views=noteEditors(this.app,to);
                if(!views.size)return {kind:'blocked',reason:'No open source editor'};
                for(const view of views){
                    const text=view.state.doc.toString();
                    if(text!==q.sample.value && text!==q.target)return {kind:'changed'};
                }
                for(const view of views){
                    if(view.state.doc.toString()===q.target)continue;
                    const edit=editNote(()=>noteEditors(this.app,to).has(view)?view:undefined,q.sample.value,q.target);
                    if(edit.kind!=='installed')return edit;
                }
                return {kind:'installed'};
            }
            result=await this.files.note(file,q.sample.value,q.target);
        }else if(typeof q.target!=='string' && typeof q.sample.value!=='string'){
            result=await this.budget.delivery(async owner=>{
                const a=q.sample.value as Attachment,b=q.target as Attachment;
                const before=await this.client.codec.attachment(a,owner);this.budget.retain(owner,before.length);
                const after=await this.client.codec.attachment(b,owner);this.budget.retain(owner,after.length);
                const size=(await vault.adapter.stat(to))?.size??0;
                this.budget.check(Math.max(size,after.length));
                return this.files.attachment(file,before,after);
            });
        }else throw Error('Item kind changed');
        const unchangedNote=from===to&&typeof q.target==='string'&&q.target===q.sample.value&&loc.disk===q.target;
        if(result.kind==='installed'){
            if(loc.generation===q.sample.generation)loc.pendingEditor=undefined;
            this.setDisk(loc,q.target);
            if(!unchangedNote)loc.diskGeneration++;
        }
        if(result.kind==='changed'){
            const disk=await this.read(to,loc.kind);
            // Opening the note can invalidate the closed-note operation even
            // though the disk and editors already agree. Keep that sample valid.
            if(unchangedNote && disk===q.target && same())
                return {kind:'installed'};
            this.setDisk(loc,disk);loc.diskGeneration++;
        }
        return result;
    }
    // A populated folder can appear without individual child events. Rescan its
    // subtree, then enroll the files the snapshot newly made visible.
    private async refreshFolder(path:string){
        const within=(file:TFile)=>file.path===path||file.path.startsWith(path+'/');
        const before=new Set(this.inventory.files().filter(within).map(file=>file.path));
        await this.inventory.refresh(path);
        for(const file of this.inventory.files())if(within(file)&&!before.has(file.path)){
            try{await this.enroll(file)}catch(error){this.ui.problem(undefined,error)}
        }
    }
    private async enroll(file:TFile){
        const path=file.path;
        if(this.closed||this.joining||this.paths.has(path)||!this.included(path)||!validVaultPath(path)||this.localLimit(file)||this.app.vault.getFileByPath(path)!==file)return;
        await this.client.serialize('path/'+path,async()=>{
            if(!this.closed&&!this.paths.has(path)&&this.app.vault.getFileByPath(path)===file)
                await this.client.create(path,file.extension.toLowerCase()==='md'?'note':'attachment').catch(error=>{
                    if(!(error instanceof EnrollmentDeferred))throw error;
                });
        });
    }
    private event(action:()=>Promise<void>){
        if(this.closed)return;
        if(this.buffered){this.buffered.push(action);return}
        action().catch(e=>this.ui.problem(undefined,e));
    }
    private async observe(file:TFile,path:string,kind:'create'|'modify'|'delete'){
        if(kind!=='delete'&&this.app.vault.getFileByPath(path)!==file)return;
        const loc=this.paths.get(path);
        if(!loc){if(kind!=='delete')await this.enroll(file);return}
        await this.client.serialize(loc.item,async()=>{
            if(this.paths.get(path)!==loc||this.closed||this.client.pausedForDisk(loc.item))return;
            const local=await this.client.item(loc.item,false);
            if(this.paths.get(path)!==loc)return;
            const adapter=this.app.vault.adapter;
            if(kind==='delete'){
                const condition=await inspectPath(adapter,path);
                if(condition==='missing'){
                    await local.diskRemoved(this.sample(loc));
                    this.move(loc,null);this.setDisk(loc,undefined);
                }
                if(condition!=='present')return;
            }
            const editorOpen=loc.kind==='note' && noteEditors(this.app,path).size>0;
            const sample=this.sample(loc),stamp=local.captureDiskSave();
            let observed=path,value:Value|undefined,missing:Error|undefined;
            try{
                const condition=kind==='delete'?'present':await inspectPath(adapter,path);
                if(condition==='present'){
                    if(kind!=='modify'||file.path===path)value=await this.read(path,loc.kind,undefined,loc.disk);
                }else if(condition!=='missing')return;
            }catch(error){
                const code=(error as NodeJS.ErrnoException|null)?.code;
                if(code!=='ENOENT' && !(code===undefined && error instanceof Error && error.message==='Unverified file'))throw error;
                missing=error instanceof Error?error:new Error(String(error));
            }
            // The native rename can complete during any stat or read, before
            // the queued rename handler can update the binding.
            if(kind==='modify' && loc.kind==='note' && file.path!==path){
                observed=file.path;
                const moved=()=>this.paths.get(path)===loc && !this.paths.has(observed) &&
                    file.path===observed && this.app.vault.getFileByPath(observed)===file;
                const changed=missing??Error('Path changed during save: '+path);
                if(!this.included(observed) || !moved())throw changed;
                const {mtime,size}=file.stat;
                if(await inspectPath(adapter,observed)!=='present' || !moved())throw changed;
                value=await this.read(observed,loc.kind,undefined,loc.disk);
                if(value===undefined || !moved() || file.stat.mtime!==mtime || file.stat.size!==size)throw changed;
                loc.moving={file,path:observed};
            }else if(missing)throw missing;
            if(value===undefined)return;
            const previous=loc.disk;
            if(previous===undefined){
                const intent=(await local.state()).intent;
                if(intent && !intent.installed && intent.base.path===path && !equal(value,intent.target)){
                    this.move(loc,null);
                    await this.enroll(file);
                    return;
                }
            }
            this.setDisk(loc,value);loc.diskGeneration++;
            const pending=loc.pendingEditor;
            const editors=loc.path && loc.kind==='note'?noteEditors(this.app,observed):undefined;
            const changed=previous===undefined || !equal(previous,value);
            let delayed:number|undefined;
            if((editors?.size || pending?.file===file) && !equal(value,sample.value) && changed)
                delayed=await local.outsideSave(value,generation=>{
                    const view=loc.view,owner=view && this.documents.get(view);
                    // A split may have opened while the item transaction waited.
                    const live=noteEditors(this.app,observed);
                    return kind==='modify' && observed===path && file.path===path && loc.path===path &&
                        editors?.size===1 && !!view && editors.has(view) && live.size===1 && live.has(view) &&
                        owner?.file===file &&
                        this.app.vault.getFileByPath(path)===file && view.state.field(editorInfoField,false)?.file===file &&
                        owner.watch?.location===loc && owner.doc===view.state.doc &&
                        loc.typedFrom!==undefined && loc.typedFrom<=generation && generation<sample.generation;
                });
            else {
                const diskOnly=!editorOpen && !editors?.size;
                await local.diskSaved(value,diskOnly || equal(value,sample.value)?stamp:undefined);
            }
            // A duplicate or an intermediate save cannot retire newer typing.
            if(pending && loc.pendingEditor===pending && pending.file===file && sample.generation===loc.generation &&
                equal(value,sample.value))loc.pendingEditor=undefined;
            // Duplicate notifications give no new evidence. A delayed save
            // only covers its own generation and those preceding it.
            if(changed && loc.typedFrom!==undefined)
                loc.typedFrom=delayed===undefined?undefined:Math.max(loc.typedFrom,delayed+1);
        });
        await this.client.flush(loc.item);
    }
    async start(online?:boolean){
        this.load();
        const vault=this.app.vault;
        for(const kind of ['create','modify','delete'] as const){
            const listener=(file:TAbstractFile)=>{
                const path=file.path;
                if(file instanceof TFile){
                    if(kind==='delete')this.inventory.remove(path,file);
                    else this.inventory.add(file);
                }else if(file instanceof TFolder){
                    if(kind==='delete')this.inventory.removeTree(path);
                    else if(kind==='create'&&this.included(path))this.event(()=>this.refreshFolder(path));
                }
                if(file instanceof TFile && this.included(path))this.event(()=>this.observe(file,path,kind));
            };
            this.registerEvent(kind==='create'?vault.on('create',listener):kind==='modify'?vault.on('modify',listener):vault.on('delete',listener));
        }
        this.registerEvent(vault.on('rename',(file,from)=>{
            const to=file.path;
            if(file instanceof TFolder)this.inventory.renameTree(from,to);
            else if(file instanceof TFile)this.inventory.rename(from,to);
            this.event(async()=>{
                // Snapshot a folder before move() mutates the index across awaits.
                // A file has at most one binding, even in a very large vault.
                const affected:[string,Location][]=[];
                if(file instanceof TFolder){
                    for(const [path,loc] of this.paths)
                        if(path===from || path.startsWith(from+'/'))affected.push([path,loc]);
                }else{
                    const loc=this.paths.get(from);
                    if(loc)affected.push([from,loc]);
                }
                for(const [path,loc] of affected){
                    const target=to+path.slice(from.length);
                    await this.client.serialize(loc.item,async()=>{
                        if(loc.path!==path)return;
                        await (await this.client.item(loc.item,false)).retry(this.included(target)?{path:target,deleted:false}:{path:null,deleted:true});
                        this.move(loc,this.included(target)?target:null);
                    });
                    await this.client.flush(loc.item);
                }
                if(file instanceof TFile)await this.enroll(file);
                // Tracked children have their paths now; only then discover children
                // a folder move brought in without individual file events.
                if(file instanceof TFolder&&this.included(to))await this.refreshFolder(to);
            });
        }));
        // The walk runs alongside the connection and openKnown(); enrollment
        // waits for a complete snapshot instead of delaying the socket. A failed
        // walk is rethrown after openKnown so the normal startup retry remains.
        const discover=()=>this.inventory.refresh().then(()=>({ok:true} as const),(error:unknown)=>{
            const failure=error instanceof Error?error:new Error('Vault discovery failed');
            if(!(error instanceof Error))(failure as Error&{cause?:unknown}).cause=error;
            return {ok:false,error:failure} as const;
        });
        // A flat root listing can visit every file before IndexedDB gets its
        // first turn. Start that walk after checking a visible active note.
        const activeFile=this.app.workspace.getActiveFile?.();
        let inventoryOutcome=activeFile?.extension.toLowerCase()==='md'?undefined:discover();
        const inventory=()=>inventoryOutcome??=discover();
        let enrolling:Promise<void>|undefined;
        const enrollFiles=()=>enrolling??=(async()=>{
            for(const file of this.inventory.files()){
                // Nearly every file is already mapped. Do not queue a turn for each.
                if(this.paths.has(file.path))continue;
                try{await this.enroll(file)}catch(error){this.ui.problem(undefined,error)}
            }
        })();
        const enrollAfterDiscovery=async()=>{
            const outcome=await inventory();
            if(outcome.ok)await enrollFiles();
        };
        this.joining=!(await this.client.itemIds(false,1)).length;
        // inventoryOutcome already handles a late failure after stop() unloads us.
        if(this.closed)return;
        if(this.joining)this.client.afterCatchUp=async()=>{
            if(this.closed)return;
            this.client.afterCatchUp=undefined;this.joining=false;
            await enrollAfterDiscovery();
        };
        // The connection opens while local reconciliation still runs: incoming
        // frames buffer durably in the inbox, and every per-item step on both
        // paths — openKnown's opens, the inbox drain — runs inside the same
        // serialize(item) chains, so the overlap stays ordered per item.
        const workspace=this.app.workspace,doc=workspace.rootSplit.doc,win=doc.defaultView;
        const available=()=>!doc.hidden && (win?.navigator.onLine??navigator.onLine);
        const initial=online??available();
        const focused=async()=>{
            const ids=new Set<string>();
            // keys() stays lazy unless a deferred tab has an unresolved embed.
            for(const path of openNotePaths(this.app,this.paths.keys())){
                const loc=this.paths.get(path);
                if(loc?.kind==='note')ids.add(loc.item);
            }
            await this.client.focusItems(ids);
        };
        const changed=()=>{
            this.startupEditors?.clear();
            if(this.buffered || this.closed)return;
            // Report a new active path immediately. Obsidian can then emit several
            // notifications for the same tab. Read the final layout once more.
            const path=workspace.activeEditor?.file?.path;
            if(this.focusBurst && this.focusBurst.path===path){this.focusBurst.again=true;return}
            const burst=this.focusBurst={path,again:false};
            queueMicrotask(()=>{
                if(this.focusBurst!==burst)return;
                this.focusBurst=undefined;
                if(burst.again)this.event(focused);
            });
            this.event(focused);
        };
        this.registerEvent(workspace.on('file-open',changed));
        this.registerEvent(workspace.on('layout-change',changed));
        this.registerEvent(workspace.on('active-leaf-change',changed));
        this.registerEvent(workspace.on('window-open',changed));
        this.registerEvent(workspace.on('window-close',changed));
        const editors=this.startupEditors=new StartupEditors();
        try{
            if(initial&&!this.closed)this.client.connect();
            const activePath=workspace.activeEditor?.file?.path??activeFile?.path;
            await this.client.openKnown(activePath,()=>{void inventory()});
            const discovery=await inventory();
            if(!discovery.ok)throw discovery.error;
            if(!this.joining)await enrollFiles();
        }finally{
            editors.clear();
            this.startupEditors=undefined;
        }
        while(this.buffered?.length)await this.buffered.shift()!();
        this.buffered=undefined;
        for(const view of noteEditors(this.app,path=>this.paths.get(path)?.kind==='note'))this.watch(view,view.state.doc);
        if(this.closed)return;
        if(win){
            this.registerDomEvent(win,'offline',()=>this.client.disconnect());
            this.registerDomEvent(win,'online',()=>{
                if(!this.closed && available() && this.client.connection.status==='offline')this.client.connect();
            });
            this.registerDomEvent(doc,'visibilitychange',()=>{
                const docs=new Set<Document>([doc]);workspace.iterateAllLeaves(leaf=>docs.add(leaf.view.containerEl.ownerDocument));
                this.focusBurst=undefined;
                if([...docs].every(d=>d.hidden)){
                    this.client.disconnect();this.event(()=>this.client.focusItems(new Set()));
                }else if(win.navigator.onLine){this.client.connect();this.event(()=>this.client.syncPass());this.event(focused)}
            });
            // Android can regain connectivity while openKnown is mapping the
            // vault. Reconcile once after subscribing, respecting start(false).
            if(online===undefined && initial!==available()){
                if(initial)this.client.disconnect();
                else this.client.connect();
            }
        }
        await focused();
    }
    private committed(key:string|TypingCopy,error?:unknown){
        if(error instanceof EnrollmentDeferred)return;
        if(error!==undefined){this.undurable.add(key);this.ui.durability(error)}
        else if(this.undurable.delete(key)&&!this.undurable.size)this.ui.durability(null);
    }
    async drainWrites(){
        await this.client.settled();
        await Promise.all(this.writes);
        if(this.undurable.size)throw Error('Save the pending changes before leaving.');
    }
    private track(promise:Promise<void>){
        this.writes.add(promise);
        void promise.catch(()=>{}).finally(()=>this.writes.delete(promise));
    }
    private watch(view:EditorView,doc:Text,reset=false){
        const info=view.state.field(editorInfoField,false);
        const file=info?.app===this.app?info.file:null;
        if(this.closed)return;
        const loc=file && this.app.vault.getFileByPath(file.path)===file?this.paths.get(file.path):undefined;
        let owner=this.documents.get(view);
        if(!owner || reset || owner.doc!==doc || (file===owner.file && loc && owner.watch && owner.watch.location!==loc)){
            // Keep the original baseline while startup or a late file getter
            // catches up, even if the user has already started typing.
            owner={file,doc,baseline:doc,pending:!!owner};
            this.documents.set(view,owner);
        }else if(owner.file!==file){
            // Even identical notes must not exchange ownership on metadata alone.
            if(owner.file && !owner.pending)return;
            owner.file=file;
        }
        // A native rename moves the same TFile before paths catches up.
        if(!loc||loc.kind!=='note'||owner.watch)return owner;
        // Startup reserves paths before reading them. Binding now would judge this
        // document without its disk text. Keep the original baseline instead: the next
        // update, or the end of start(), compares it with the text that was read.
        if(this.buffered && unread.has(loc))return owner;
        if(loc.cold){
            // Save the editor's original baseline above. A keystroke can arrive
            // before the durable read finishes, including in another split.
            if(!loc.waking){
                loc.waking=this.client.item(loc.item,false).then(()=>{}).finally(()=>{loc.waking=undefined});
            }
            if(!owner.warming){
                owner.warming=true;
                const opening=owner;
                this.track(loc.waking.catch(error=>this.ui.problem(loc.item,error)).then(async()=>{
                    opening.warming=false;
                    if(!loc.cold && !this.closed && this.documents.get(view)===opening && file &&
                        loc.path===file.path && this.paths.get(file.path)===loc && noteEditors(this.app,file.path).has(view)){
                        this.watch(view,view.state.doc);
                        if(opening.watch){
                            if(opening.watch.verified && !opening.baseline.eq(opening.doc))
                                this.event(()=>this.client.flush(loc.item));
                            return;
                        }
                    }
                    // The split closed or switched documents before its read.
                    // Preserve intervening typing as a reviewable unverified copy.
                    if(!opening.baseline.eq(opening.doc))
                        await this.typingCopy(loc,false).attach(opening.baseline,opening.doc);
                }));
            }
            return owner;
        }
        const reference=typeof loc.disk==='string'?view.state.toText(loc.disk):undefined;
        const verified=reference?.eq(owner.baseline)??false;
        if(owner.pending && !verified)return owner;
        // A same-file setValue can restore disk text without a modify event.
        // Replace only this view's outgoing fallback, before the leaf can move.
        // Keep the restored document in case an older save is still in flight.
        if(verified && file && owner.baseline===doc && loc.view===view &&
            loc.pendingEditor?.file===file && loc.pendingEditor.doc!==doc){
            loc.pendingEditor={file,doc};
            loc.generation++;
        }
        // A dirty first attachment may be a real draft or a stale editor.
        // Preserve the full text but never authorize Restore from it.
        const copy=this.typingCopy(loc,verified),watch={copy,location:loc,verified};
        loc.typedFrom=undefined;
        owner.watch=watch;owner.pending=false;
        this.event(async()=>{const state=await (await this.client.item(loc.item,false)).state();if(!this.closed && this.documents.get(view)?.watch===watch)this.syncViews(state)});
        this.track(copy.attach(reference??doc,doc));
        return owner;
    }
    private typingCopy(loc:Location,verified:boolean){
        const copy=new TypingCopy({write:async(...args)=>{
            try{await this.typing.write(...args);this.committed(copy)}
            catch(error){this.committed(copy,error);throw error}
        }},loc.item,loc.inc,verified);
        return copy;
    }
    readonly extension=ViewPlugin.define(view=>{
        this.startupEditors?.clear();
        // CM reuses Text.empty when setState opens another empty note.
        this.watch(view,view.state.doc,true);
        return {update:update=>{
            if(!update.docChanged){this.watch(view,update.state.doc);return}
            for(const tr of update.transactions){
                if(!tr.docChanged)continue;
                const remote=tr.annotation(Transaction.remote);
                // A whole-document load can precede the file getter. Preserve
                // explicit pastes, deletions, undo and incoming sync changes.
                const user=tr.annotation(Transaction.userEvent);
                let load=!remote && !user;
                if(load)tr.changes.iterGaps(()=>{load=false});
                if(load){
                    this.watch(view,tr.newDoc);
                    continue;
                }
                const owner=this.watch(view,tr.startState.doc);
                if(!owner){
                    // A final keystroke can still belong to the outgoing document.
                    const old=this.documents.get(view);
                    if(old?.doc===tr.startState.doc && user && !remote){
                        if(this.buffered && this.db.checkingUpgrade)old.startupEdit=null;
                        old.doc=tr.newDoc;
                        if(old.watch)this.track(old.watch.copy.track(tr));
                    }else this.watch(view,tr.newDoc);
                    continue;
                }
                owner.doc=tr.newDoc;
                // Only an unbroken local edit sequence from the original
                // baseline explains an autosave. Null disqualifies this
                // document even if the next transaction is a keystroke.
                if(this.buffered && this.db.checkingUpgrade){
                    const {file,startupEdit:prior}=owner;
                    if(!user || remote || !file || prior===null ||
                        this.app.vault.getFileByPath(file.path)!==file ||
                        (prior ? prior.file!==file || prior.path!==file.path : owner.baseline!==tr.startState.doc))
                        owner.startupEdit=null;
                    else owner.startupEdit??={file,path:file.path};
                }
                const watch=owner.watch;
                if(!watch)continue;
                const loc=watch.location;
                // Only consecutive local edits in one verified document can
                // account for a delayed save of a frozen intermediate value.
                loc.generation++;
                if(remote || !user || !watch.verified)loc.typedFrom=undefined;
                else if(loc.view!==view || loc.typedFrom===undefined)loc.typedFrom=loc.generation;
                loc.view=view;
                loc.pendingEditor=watch.verified && owner.file?{file:owner.file,doc:tr.newDoc}:undefined;
                this.track(watch.copy.track(tr));
                if(!remote){
                    // A delayed editor tick must still belong to this document.
                    // Host saves and close retain their own reconciliation paths.
                    const generation=loc.generation;
                    this.client.dirty(loc.item,()=>{
                        const file=owner.file;
                        return !this.closed && watch.verified && !view.composing && !!file &&
                            this.documents.get(view)?.watch===watch && owner.doc===view.state.doc &&
                            loc.generation===generation && loc.view===view && loc.path===file.path && this.paths.get(file.path)===loc &&
                            this.app.vault.getFileByPath(file.path)===file && view.state.field(editorInfoField,false)?.file===file &&
                            noteEditors(this.app,file.path).has(view);
                    });
                    this.event(()=>this.client.tick(loc.item));
                }
            }
        },destroy:()=>{
            this.startupEditors?.clear();
            const owner=this.documents.get(view),loc=owner?.watch?.location;
            if(owner)owner.watch=undefined;
            if(loc?.view===view){loc.view=undefined;loc.typedFrom=undefined}
            if(loc)this.event(()=>this.client.flush(loc.item));
        }};
    });
    async typingOffers(onlyPath?:string){
        const versions=new Map<string,{screen:ReturnType<VaultSession['sample']>;op:string;path:string}>();
        const rows=await this.typing.offers(async(item,inc)=>{
            const path=this.pathOf(item),loc=path && this.paths.get(path);
            if(!loc || !path || loc.kind!=='note' || loc.inc!==inc || onlyPath && path!==onlyPath)return [];
            return [{open:async()=>{
                const {screen,state}=await this.review(item),text=screen.value;
                if(typeof text!=='string')return;
                if(state.base.content!==text && await this.read(path,loc.kind)!==text)return;
                versions.set(item,{screen,op:state.base.op,path});return text;
            }}];
        });
        return rows.flatMap(offer=>{
            const evidence=offer.item && versions.get(offer.item);
            if(evidence)return [{offer,...evidence}];
            if(offer.damaged && !onlyPath)return [{offer,screen:{value:'',generation:0,diskGeneration:0},op:'',path:''}];
            return [];
        });
    }
    async restoreTyping(review:Awaited<ReturnType<VaultSession['typingOffers']>>[number]){
        const {offer,screen,op}=review;
        if(!offer.item || offer.damaged || typeof screen.value!=='string')return false;
        let target=screen.value;
        for(const {start,removed,inserted} of offer.missing.slice().reverse()){
            if(target.slice(start,start+removed.length)!==removed)return false;
            target=target.slice(0,start)+inserted+target.slice(start+removed.length);
        }
        if(!await this.client.replace(offer.item,target,screen,op))return false;
        await this.typing.discard(offer);
        return true;
    }
    async stop(){
        this.startupEditors?.clear();
        this.startupEditors=undefined;
        this.closed=true;this.unload();this.client.disconnect();
        await this.client.settled();await Promise.allSettled(this.writes);await this.typing.close();await this.db.close();
    }
}
