import {ChangeSet, Text, Transaction} from '@codemirror/state';
import {markdownStrategy, spans} from '../merge/markdown.ts';

// Only TypingCopy, fed by the host's verified editor binding, marks the source.
// Older builds could pair a valid note identity and base with another editor's text.
const editorSource='verified-editor-v1';
interface Draft {session:string;item:string;incarnation:string;text:string;change:number;source?:typeof editorSource}
const survivingText=(draft:unknown)=>typeof draft==='string'?draft:
    draft&&typeof draft==='object'&&'text' in draft&&typeof draft.text==='string'?draft.text:undefined;
const draftFields=(draft:unknown)=>draft!==null&&typeof draft==='object'?draft as Partial<Record<keyof Draft,unknown>>:undefined;
const counter=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)?value:undefined;
export type Missing = {start:number;removed:string;inserted:string};
type Offer = {session:IDBValidKey;item?:string;incarnation?:string;change?:number;missing:Missing[];damaged?:{text?:string;unverified?:true}};

// The first entry is the current note. History can cover verified edits only.
// Read through the recovery UI's opener. An expired reference returns undefined.
interface RecoveryVersion {open():Promise<string|undefined>}
async function openVersion(version:RecoveryVersion){
    try{return await version.open()}catch{return undefined}
}

// Two rows per editor session. Base and draft change atomically, while the
// unchanged reference consumes no writes on subsequent keystrokes.
export class TypingStore {
    private connection?:Promise<IDBDatabase>;
    constructor(private name:string,private factory:IDBFactory=indexedDB,
        private unavailable:(error:Error)=>void){}
    private database(){
        return this.connection??=new Promise<IDBDatabase>((resolve,reject)=>{
            const open=this.factory.open(this.name);
            open.onupgradeneeded=()=>{open.result.createObjectStore('bases');open.result.createObjectStore('drafts')};
            open.onsuccess=()=>{
                const db=open.result;
                db.onversionchange=()=>{db.close();this.connection=undefined};
                resolve(db);
            };
            open.onerror=()=>reject(open.error??Error('Cannot open typing copies.'));
        }).catch(e=>{this.connection=undefined;throw e});
    }
    private async update(change:(bases:IDBObjectStore,drafts:IDBObjectStore)=>void){
        const db=await this.database();
        await new Promise<void>((resolve,reject)=>{
            const tx=db.transaction(['bases','drafts'],'readwrite',{durability:'strict'});
            tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error??Error('Typing copy transaction aborted.'));
            try{change(tx.objectStore('bases'),tx.objectStore('drafts'))}catch(e){tx.abort();reject(e instanceof Error?e:Error(String(e)))}
        });
    }
    write(draft:Draft,base?:string,recoverBase?:()=>string){
        return this.update((bases,drafts)=>{
            if(draft.text===base){drafts.delete(draft.session);bases.delete(draft.session);return}
            if(base!==undefined)bases.put(base,draft.session);
            else {
                const exists=bases.getKey(draft.session);
                exists.onsuccess=()=>{if(exists.result===undefined){if(recoverBase)bases.put(recoverBase(),draft.session);else bases.transaction.abort()}};
            }
            drafts.put(draft,draft.session);
        }).catch(e=>{this.unavailable(Error('Typing copies unavailable: '+String(e)));throw e});
    }
    private async rows(){
        const db=await this.database();
        type Row={key:IDBValidKey;base:unknown;draft:unknown};
        return new Promise<Row[]>((resolve,reject)=>{
            const tx=db.transaction(['drafts','bases']),values:Row[]=[];
            const drafts=tx.objectStore('drafts'),keys=drafts.getAllKeys();
            keys.onsuccess=()=>{for(const key of keys.result){
                const row:typeof values[number]={key,base:undefined,draft:null};
                values.push(row);
                const draft=drafts.get(key),base=tx.objectStore('bases').get(key);
                draft.onsuccess=()=>{row.draft=draft.result};base.onsuccess=()=>{row.base=base.result};
                draft.onerror=base.onerror=event=>event.preventDefault();
            }};
            tx.oncomplete=()=>resolve(values);tx.onabort=()=>reject(tx.error??Error('Typing copy transaction aborted.'));
        });
    }
    async savedCopies(){
        return (await this.rows()).flatMap(({draft,base})=>{
            const text=survivingText(draft),fields=draftFields(draft);
            const item=fields?.source===editorSource?fields.item:undefined;
            return text!==undefined && text!==base?[{item:typeof item==='string'?item:undefined,text}]:[];
        });
    }
    async offers(versions:(item:string,incarnation:string)=>Promise<readonly RecoveryVersion[]>):Promise<Offer[]>{
        const rows=await this.rows(), offers:Offer[]=[];
        // VaultSession retains one reviewed screen per note. All drafts for that
        // note must compare against the same screen, including copy-only rows.
        const reviewed=new Map<string,readonly RecoveryVersion[]>();
        for(const {key,base,draft:raw} of rows){
            const draft=draftFields(raw);
            const offer:Offer={session:key,change:counter(draft?.change),missing:[]};
            if(!draft||key!==draft.session||typeof base!=='string'||typeof draft.text!=='string'||
                typeof draft.item!=='string'||typeof draft.incarnation!=='string'||!Number.isSafeInteger(draft.change)){
                offers.push({...offer,damaged:{text:survivingText(raw)}});continue;
            }
            const text=draft.text;
            if(text===base){await this.discard({...offer,damaged:{text}});continue}
            const id=JSON.stringify([draft.item,draft.incarnation]);
            let sources=reviewed.get(id);
            if(!sources){
                const [current,...history]=await versions(draft.item,draft.incarnation).catch(()=>[]);
                const value=current?await openVersion(current):undefined;
                sources=[{open:async()=>value},...history];
                reviewed.set(id,sources);
            }
            if(draft.source!==editorSource){
                // Exact equality suppresses a notice, never deletes the copy. A
                // merge or a history match cannot establish where it belongs.
                if(await sources[0]!.open()!==text)offers.push({...offer,damaged:{text,unverified:true}});
                continue;
            }
            offer.item=draft.item;
            offer.incarnation=draft.incarnation;
            const diff=(value:string)=>spans(value,markdownStrategy(base,text,value).value)
                .map(s=>({start:s.start,removed:value.slice(s.start,s.end),inserted:s.text}));
            let first:Missing[]|undefined,covered=false;
            for(const version of sources){
                const value=await openVersion(version);
                if(typeof value!=='string')continue;
                const missing=diff(value);
                if(!missing.length){covered=true;break}
                first??=missing;
            }
            if(covered)await this.discard(offer);
            else if(first)offers.push({...offer,missing:first});
        }
        return offers;
    }
    discard(offer:Pick<Offer,'session'|'change'|'damaged'>){
        return this.update((bases,drafts)=>{
            const row=drafts.get(offer.session);
            row.onsuccess=()=>{const draft:unknown=row.result;if(counter(draftFields(draft)?.change)===offer.change&&
                (offer.damaged?survivingText(draft)===offer.damaged.text:Number.isSafeInteger(offer.change)&&draftFields(draft)?.source===editorSource)){
                drafts.delete(offer.session);bases.delete(offer.session);
            }};
        });
    }
    async close(){(await this.connection)?.close();this.connection=undefined}
}

export class TypingCopy {
    private session=crypto.randomUUID();
    private generation=0;
    private reference?:Text;
    private stored?:Text;
    private pending?:{base:Text;doc:Text;change:number};
    private writing?:Promise<void>;
    constructor(private store:Pick<TypingStore,'write'>,private item:string,private incarnation:string,private verified=true){}
    // An editor can already be dirty when the host starts watching it. The
    // host supplies its known reference and takes both samples before it yields.
    attach(reference:Text,live:Text):Promise<void>{
        if(this.reference)throw Error('Typing session is already attached');
        this.reference=reference;
        return reference.eq(live)?Promise.resolve():this.enqueue(live);
    }
    // Feed local editor edits and the adapter's annotated incoming edits.
    // A host load starts a new editor session. It is not a user transaction.
    track(t:Transaction):Promise<void>{
        if(!t.docChanged)return Promise.resolve();
        if(t.annotation(Transaction.remote)){
            if(this.reference){
                const live=t.startState.doc,ref=this.reference;
                const undoLocal=ChangeSet.of(spans(live.toString(),ref.toString()).map(s=>({from:s.start,to:s.end,insert:s.text})),live.length);
                this.reference=t.changes.map(undoLocal).apply(ref);
            }
            return this.writing??Promise.resolve();
        }
        this.reference??=t.startState.doc;
        return this.enqueue(t.newDoc);
    }
    private enqueue(doc:Text):Promise<void>{
        this.pending={base:this.reference!,doc,change:++this.generation};
        this.writing??=this.drain();
        return this.writing;
    }
    private async drain(){
        try{
            while(this.pending){
                const p=this.pending;this.pending=undefined;
                try{
                    const text=p.doc.toString();
                    const base=p.doc.eq(p.base)?text:this.stored?.eq(p.base)?undefined:p.base.toString();
                    await this.store.write({source:this.verified?editorSource:undefined,item:this.item,incarnation:this.incarnation,session:this.session,change:p.change,text},base,()=>p.base.toString());
                    this.stored=p.base;
                }catch(e){if(!this.pending)throw e}
            }
        }finally{this.writing=undefined}
    }
}
