import {hex,sha256} from '../../../protocol/ownsync';
import {Modal, type App} from 'obsidian';
import {Flow,type List,type Result} from './flow';
import {ListModal,type Tab} from './listModal';
import {deletedList,historyList,recoveryTabs,snapshotsList,type RecoveryHost,type HistoryVersion,type DeletedItem,type SnapshotSummary,type SnapshotNote} from './recovery';
import {keptList,missingList,type Kept,type Missing} from './missing';
import {unsavedList,type Unsaved} from './unsaved';
import type {VaultSession} from '../session';
import type {VersionKey} from '../engine/item';
import type {Value} from '../engine/client/seal';
import {say} from '../notice';

type Review=Awaited<ReturnType<VaultSession['review']>>;
type TypingReview=Awaited<ReturnType<VaultSession['typingOffers']>>[number];
async function stamp({state,screen}:Review){
    const value=screen.value,hash=typeof value==='string'?hex(await sha256(new TextEncoder().encode(value))):value.hash;
    return JSON.stringify([state.base.op,screen.generation,screen.diskGeneration,hash]);
}
type Pointer={item:string;rev:number};
type Snapshot=NonNullable<Awaited<ReturnType<VaultSession['client']['snapshot']>>>;
type Version=VersionKey & {reason?:string};
const show=(v:Value|null)=>typeof v==='string'?v:v?`Attachment · ${v.size} bytes`:undefined;
const title=(time:number)=>new Date(time).toLocaleString();
const completed=(failures:string[],count:number):Result=>!failures.length?'done':failures.length===count?'changed':{partly:failures};

export class SessionScreens {
    private modals=new Map<string,Modal>();
    constructor(private app:App,private session:VaultSession,private current:()=>boolean,private snapshotsOn:()=>boolean){}
    close(){for(const m of this.modals.values())m.close();this.modals.clear()}
    private modal(key:string,make:()=>Modal){
        if(this.modals.has(key))return;
        const m=make(),close=m.onClose.bind(m);
        this.modals.set(key,m);m.onClose=()=>{close();this.modals.delete(key)};m.open();
    }
    openClashes(){
        const s=this.session;
        type Row={item:string;path:string;deleted:boolean};
        this.modal('clashes',()=>{
            const list:List<Row>={
                title:'Clashes',empty:'No clashes.',key:r=>r.item,name:r=>r.path,detail:()=>'Kept in History',
                load:async()=>{
                    const rows:Row[]=[];
                    for(const item of await s.ids()){
                        const {state}=await s.review(item);
                        if(state.base.rev && (await s.client.versions(item)).some(v=>v.reason==='clash'))
                            rows.push({item,path:state.base.path??state.previousPath??item,deleted:state.base.deleted});
                    }
                    return rows;
                },
                each:[{label:()=>'Review',run:async([r])=>{
                    if(!r || !this.current())return 'changed';
                    const file=this.app.vault.getFileByPath(r.path);
                    this.modals.get('clashes')?.close();
                    if(!r.deleted && file?.extension==='md' && s.itemAt(file.path)===r.item)await this.app.workspace.getLeaf().openFile(file);
                    else this.recovery(r.deleted?'deleted':'history',r.item);
                    return 'done';
                },done:''}]
            };
            return new ListModal(this.app,new Flow(list,say));
        });
    }
    openMissing(){
        const s=this.session,seen=new WeakMap<Missing,string>();
        const answer=async(rows:readonly Missing[],choice:'bring back'|'delete everywhere'):Promise<Result>=>{
            const failed=[];
            for(const row of rows){
                const op=seen.get(row);
                if(!this.current() || !op || !await s.client.answerMissing(row.item,choice,{op,path:row.path},()=>s.absent(row.path)))failed.push(row.path);
            }
            return completed(failed,rows.length);
        };
        const gone=():List<Missing>=>{
            const list=missingList({missing:()=>[],bringBack:r=>answer(r,'bring back'),deleteEverywhere:r=>answer(r,'delete everywhere')});
            list.load=async()=>{
                const rows:Missing[]=[];
                for(const item of await s.ids()){
                    if(await s.client.itemStatus(item)!=='missing on this device')continue;
                    const {state,missing}=await s.review(item),path=state.base.path;
                    if(path && missing){const row={item,path,rev:state.base.rev,changed:'Missing on this device'};rows.push(row);seen.set(row,state.base.op)}
                }
                return rows;
            };
            return list;
        };
        const kept=():List<Kept>=>keptList({
            kept:async()=>{
                const rows:Kept[]=[];
                for(const delivery of await s.quarantined())
                    rows.push({item:delivery.item,seq:delivery.seq,name:s.pathOf(delivery.item)??delivery.item});
                return rows;
            },
            text:async k=>show((await s.recoverQuarantined(k.item,k.seq)).content),
            drop:async k=>{
                if(!this.current())return 'changed';
                await s.dropQuarantined(k.item,k.seq);
                return 'done';
            },
        });
        this.modal('missing',()=>{
            const tabs:Tab<unknown>[]=[
                {label:'Gone from this device',list:()=>gone()},
                {label:'Kept for review',list:()=>kept()},
            ];
            return new ListModal(this.app,new Flow(gone(),say),tabs);
        });
    }
    openTyping(changed?:()=>void){
        const s=this.session,seen=new WeakMap<Unsaved,TypingReview>();
        this.modal('typing',()=>{
            const list=unsavedList({offers:()=>[],restore:async row=>{
                const v=seen.get(row);
                if(!this.current()||!v||!await s.restoreTyping(v))return 'changed';
                changed?.();return 'done';
            },discard:async row=>{
                const v=seen.get(row);if(!this.current()||!v)return 'changed';await s.discardTyping(v.offer);
                changed?.();return 'done';
            }});
            list.load=async()=>{
                const rows:Unsaved[]=[];
                for(const v of await s.typingOffers()){
                    const path=v.offer.damaged?null:v.path;
                    const {offer}=v,preview=offer.damaged?.text??offer.missing.map(m=>(m.removed?'Remove: '+m.removed+'\n':'')+'Insert: '+m.inserted).join('\n');
                    const unverified=offer.damaged?.unverified;
                    const name=unverified?'Typing copy from an unknown note':path||'Damaged typing copy';
                    const row={session:String(offer.session),change:offer.change??0,name,path:path||null,saved:'On this device',text:preview,damaged:!!offer.damaged,unverified};
                    rows.push(row);seen.set(row,v);
                }
                return rows;
            };
            return new ListModal(this.app,new Flow(list,say));
        });
    }
    recovery(tab:'history'|'deleted'|'snapshots',item?:string){
        this.modal('recovery',()=>{
            const s=this.session,c=s.client;
            const versions=new WeakMap<HistoryVersion|DeletedItem,{item:string;key:Version;review:Review}>();
            const manifests=new WeakMap<SnapshotSummary,{manifest:Snapshot;reviews:Map<string,string>}>();
            const files=new WeakMap<SnapshotNote,Pointer>();
            const preview=async(row:HistoryVersion|DeletedItem)=>{
                const v=versions.get(row);
                return v?show((await c.version(v.item,v.key)).content):undefined;
            };
            const restore=async(row:HistoryVersion|DeletedItem):Promise<Result>=>{
                const v=versions.get(row);
                return v && this.current() && await c.restoreVersion(v.item,v.key,v.review.screen,v.review.state.base.op)?'done':'changed';
            };
            const host:RecoveryHost={
                history:async()=>{
                    if(!item)return [];
                    const review=await s.review(item),base=review.state.base;
                    if(!base.rev)return [];
                    const current={id:base.op,label:'Now',current:true,restorable:false};
                    versions.set(current,{item,key:{rev:base.rev,n:0},review});
                    return [current,...(await c.versions(item)).filter(v=>v.n||v.rev!==base.rev).map(v=>{
                        const row={id:item+'/'+v.rev+'/'+v.n,label:title(v.at),source:v.reason,clash:v.reason==='clash',restorable:true};
                        versions.set(row,{item,key:v,review});return row;
                    })];
                },previewVersion:preview,restoreVersion:restore,
                deleted:async()=>{
                    const rows:DeletedItem[]=[];
                    for(const id of await s.ids()){
                        const review=await s.review(id),base=review.state.base;
                        if(!base.rev || !base.deleted)continue;
                        for(const v of (await c.versions(id)).filter(v=>v.reason==='deleted'||v.reason==='clash')){
                            const row={id:id+'/'+v.rev+'/'+v.n,name:review.state.previousPath??id,deleted:title(v.at),clash:v.reason==='clash',restorable:true};
                            versions.set(row,{item:id,key:v,review});rows.push(row);
                        }
                    }
                    return rows;
                },previewDeleted:preview,restoreDeleted:restore,
                snapshots:async()=>{
                    const rows:SnapshotSummary[]=[],reviews=new Map<string,string>();
                    for(const manifest of await c.snapshots()){
                        const row={id:manifest.id,label:title(manifest.at),count:manifest.refs.length+(manifest.refs.length===1?' file':' files'),restorable:true};
                        for(const {item} of manifest.refs)if(!reviews.has(item))reviews.set(item,await stamp(await s.review(item)));
                        manifests.set(row,{manifest,reviews});rows.push(row);
                    }
                    return rows;
                },
                snapshotNotes:async row=>{
                    const m=manifests.get(row);if(!m)return [];
                    return m.manifest.refs.map((p,i)=>{const n={id:p.item,path:m.manifest.names[i]!};files.set(n,p);return n});
                },
                previewSnapshotNote:async(_row,n)=>{const p=files.get(n);return p?show((await c.version(p.item,{rev:p.rev,n:0},false)).content):undefined},
                restoreSnapshot:async row=>{
                    const m=manifests.get(row);if(!m||!this.current())return 'changed';
                    const fresh=await c.snapshot(row.id);
                    if(!fresh||JSON.stringify([fresh.refs,fresh.names])!==JSON.stringify([m.manifest.refs,m.manifest.names]))return 'changed';
                    const failed=[];
                    for(const [i,p] of fresh.refs.entries()){
                        const review=await s.review(p.item);
                        if(await stamp(review)!==m.reviews.get(p.item)||!this.current()||!await c.restoreVersion(p.item,{rev:p.rev,n:0},review.screen,review.state.base.op))failed.push(fresh.names[i]!);
                    }
                    return completed(failed,fresh.refs.length);
                }
            };
            const list={history:historyList,deleted:deletedList,snapshots:snapshotsList}[tab](host) as List<unknown>;
            const tabs=recoveryTabs(host);
            if(!this.snapshotsOn()){
                const empty='Turn snapshots on in the Worker dashboard to take daily vault snapshots.';
                if(tab==='snapshots')list.empty=empty;
                const snapshots=tabs.find(t=>t.label==='Snapshots');
                if(snapshots){const make=snapshots.list;snapshots.list=()=>({...make(),empty})}
            }
            return new ListModal(this.app,new Flow(list,say),tabs);
        });
    }
}
