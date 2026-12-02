import {validVaultPath} from '../engine/client/seal';
import {legacyItemId} from '../legacyItemId';
import * as Y from 'yjs';
import {sha256,hex,hmac,engineKey} from '../../../protocol/ownsync';
import type {VaultKeys} from '../keys';
import type {ClientDatabase} from '../engine/client/database';
import type {Opened,Value,ItemSeal} from '../engine/client/seal';
import type {State} from '../engine/item';
import {conflictName} from './legacyPlaces';
import {unbase64} from './move';
import {noteText} from './yState';
import type {CutRecord} from './moveSource';
import type {Replay} from './returnDevice';

type Seed=State<Opened,Value>;
export function recoverySaves(db:ClientDatabase,codec:ItemSeal,epoch:number,keys:VaultKeys,generation?:number) {
    const raw=keys.keyFor(epoch);
    if(!raw)throw Error('Missing move key.');
    // Retry the same private copy without making visible item IDs guessable from their text.
    const secret=engineKey(raw,keys.vaultId,'move-local');
    const member=hex(keys.me.id);
    const fingerprint=async(...parts:unknown[])=>hex(await hmac(await secret,new TextEncoder().encode(JSON.stringify([member,...parts])))).slice(0,32);
    async function writer(b:Opened){
        const original=keys.keyFor(b.epoch);
        if(!original)throw Error('Missing key for this device’s move record.');
        const key=b.epoch===epoch?secret:engineKey(original,keys.vaultId,'move-local');
        return hex(await hmac(await key,new TextEncoder().encode(JSON.stringify(
            ['writer',member,generation,b.item,b.incarnation])))).slice(0,32);
    }
    const ambiguous='This device already has sync records that cannot be identified as this move. Keep its backup and open the original device.';
    async function store(seed:Seed) {
        const b=seed.base,key='item/'+JSON.stringify([b.vault,b.item,b.incarnation]);
        seed.writer=await writer(b);
        await db.update<Seed,void>(key,old=>{
            if(old && (old.writer!==seed.writer || old.base.op!==b.op || old.attempts?.length))throw Error(ambiguous);
            // A retry before engine startup may observe new typing. Keep private versions
            // from the interrupted replay as well as the ones still on this device.
            if(old){
                for(const pin of old.pins)if(!seed.pins.some(p=>p.op===pin.op))seed.pins.push(pin);
                if(old.mine!==undefined && !same(old.mine,seed.mine) && !same(old.mine,b.content))
                    seed.pins.push({...b,op:crypto.randomUUID().replace(/-/g,''),deleted:false,deletedFrom:undefined,content:old.mine});
            }
            return {put:seed,result:undefined};
        });
    }
    function same(a:Value|null|undefined,b:Value|null|undefined){
        return a===b || !!a && !!b && typeof a==='object' && typeof b==='object' && a.hash===b.hash && a.size===b.size;
    }
    async function priorSeeds(){
        const rows=await db.entries<Seed>('item/');
        for(const row of rows)if(row.writer!==await writer(row.base) || row.attempts?.length)throw Error(ambiguous);
        return new Map(rows.map(row=>[row.base.item,row]));
    }
    async function create(path:string,value:Value,identity?:string,onDisk=false) {
        if(!validVaultPath(path))return;
        const item=identity??await fingerprint('copy',path,typeof value==='string'?value:value.hash);
        const inc=await fingerprint('incarnation',item);
        const base:Opened={vault:codec.vault,item,incarnation:inc,kind:typeof value==='string'?'note':'attachment',version:1,
            epoch,op:'0'.repeat(32),rev:0,deleted:true,path:null,content:null,last:{}};
        await store({base,writer:'',pins:[],mine:value,...(onDisk?{disk:value}:{dirty:true}),
            placement:{path,deleted:false,shown:value,id:await fingerprint('place',item)}});
    }
    function baseFor(c:CutRecord):Opened {
        const deleted=c.row.deleted!==null;
        const content=deleted?null:c.kind==='note'?noteText(unbase64(c.state)):
            {hash:c.hash!,size:c.row.bytes.n,chunks:c.row.bytes.c,legacy:{u:c.row.bytes.u,s:c.row.bytes.s}};
        if(!deleted && typeof content==='object' && !content?.hash)throw Error('Missing frozen attachment digest.');
        return {vault:codec.vault,item:legacyItemId(c.kind==='note'?c.row.id:c.row.file),incarnation:c.inc,kind:c.kind,version:1,epoch,
            rev:deleted?2:1,op:c.op,path:c.row.path,deleted,...(deleted?{deletedFrom:1}:{}),content,last:{}};
    }
    async function submit(r:Replay){
        if('cut' in r && r.cut && !validVaultPath(r.cut.row.path))return;
        if(r.kind==='private editor')return create(r.path,r.text);
        if(r.kind==='private file'){
            if(!validVaultPath(r.path))return;
            const value=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(r.bytes);
            return create(r.path,value,await fingerprint('file',r.path),true);
        }
        if(r.kind==='left in place'){
            const base=baseFor(r.cut);
            return store({base,writer:'',pins:[],...(r.agrees && base.content?{disk:base.content}:{})});
        }
        const c=r.cut;
        const seed:Seed|undefined=c?{base:baseFor(c),pins:[],writer:''}:undefined;
        let path=c?.row.path, mine:Value|undefined, target:string|undefined, deleted=false;
        const copies:Value[]=[];
        let shown:Value|undefined, caughtUp=false;
        if(r.kind==='note'){
            const p=r.plan, a=p.action;
            path=p.source.entry?.diskPath??p.source.entry?.row?.path??p.source.oldMeta?.diskPath??p.placement?.path??path;
            if(a.kind==='create')return create(a.path,a.text,legacyItemId(p.source.id),p.file.kind==='text' && p.file.text===a.text);
            if(a.kind==='edit')mine=a.text;
            if(a.kind==='no provable base: clash copy')copies.push(...a.texts);
            if(seed && p.file.kind==='text')seed.disk=p.file.text;
            const place=p.placementPlan;
            if(place.kind==='rename')target=place.to;
            if(place.kind==='restore')target=place.path;
            if(place.kind==='confirm recorded deletion'){
                deleted=true;
                const wish=p.source.entry?.change??p.source.entry?.inFlight?.change;
                if(wish?.t==='del' && wish.snapshot){
                    const snapshot=Y.decodeSnapshot(unbase64(wish.snapshot));
                    for(const bytes of [p.source.entry?.baseState,p.source.oldBase,p.source.body,p.state]){
                        if(!bytes)continue;
                        const doc=new Y.Doc();
                        try{Y.applyUpdate(doc,bytes);if(Y.equalSnapshots(Y.snapshot(doc),snapshot)){shown=noteText(bytes);break}}
                        finally{doc.destroy()}
                    }
                }
                caughtUp=p.proof==='caught up' && shown===seed?.base.content;
            }
            if(place.kind==='placement clash' && p.localText!==undefined)await create(place.path,p.localText);
        }else{
            const p=r.plan,a=p.action;
            path=p.disk.kind==='bytes'?p.disk.path:p.source.local?.path??path;
            if(p.disk.kind==='missing' && !p.source.local && !p.source.legacy && !p.source.pending && !p.source.intent)return;
            if(p.disk.kind==='bytes' && seed)seed.disk=p.current===p.cut?.bytes.h && seed.base.content
                ? seed.base.content : await codec.stageAttachment(p.disk.bytes);
            if(a.kind==='create')return create(a.path,await codec.stageAttachment(a.bytes),legacyItemId(p.source.file),p.disk.kind==='bytes' && a.bytes===p.disk.bytes);
            if(a.kind==='edit'||a.kind==='restore'||a.kind==='rename'){mine=await codec.stageAttachment(a.bytes);target=a.path}
            if(a.kind==='confirm recorded deletion'){
                deleted=true;
                const seen=p.confirmed?.h??p.source.legacy?.bytes.h;
                caughtUp=!!seen && seen===p.cut?.bytes.h;
                if(caughtUp)shown=seed?.base.content??undefined;
            }
            if(a.kind==='no provable base: clash copy'){
                if(p.disk.kind==='bytes')copies.push(await codec.stageAttachment(p.disk.bytes));
                if(p.staged)copies.push(await codec.stageAttachment(p.staged));
            }
        }
        if(path!==undefined && !validVaultPath(path) || target!==undefined && !validVaultPath(target))return;
        if(!seed){
            if(!copies.length)return;
            if(!path)throw Error('Cannot identify the path of local work. Keep the verified backup.');
            for(const v of copies){
                const item=await fingerprint('copy',path,typeof v==='string'?v:v.hash);
                await create(conflictName(path,item),v,item);
            }
            return;
        }
        const b=seed.base;
        if(mine!==undefined)seed.mine=mine;
        if((mine!==undefined || seed.disk!==undefined) && !same(seed.disk,mine??b.content))seed.dirty=true;
        for(const value of copies){
            if(same(value,b.content))continue;
            seed.pins.push({...b,op:await fingerprint('copy',b.item,typeof value==='string'?value:value.hash),deleted:false,deletedFrom:undefined,content:value});
        }
        if(deleted || target || b.deleted && mine!==undefined){
            const id=await fingerprint('placement',b.item);
            if(deleted && shown===undefined){
                seed.notices=[{type:'delete-dropped',op:id,item:b.item,device:member,path:b.path,rev:b.rev}];
                seed.intent={base:b,sample:{value:b.content!,generation:0,diskGeneration:0},target:b.content!,installed:false};
            }else seed.placement={id,path:deleted?null:target??path??b.path,deleted,
                shown:shown??mine??b.content??'',...(!deleted||caughtUp?{basis:b.op}:{}),...(b.deleted&&!deleted?{revival:true}:{})};
        }
        if(b.deleted && c?.kind==='note')seed.textBeforeDelete=noteText(unbase64(c.state));
        if(!b.deleted && !seed.placement && seed.disk!==undefined && path && path!==b.path){
            seed.previousPath=path;
            seed.intent={base:b,sample:{value:seed.disk,generation:0,diskGeneration:0},target:mine??b.content!,installed:false,localRecovery:true};
        }
        if(b.deleted && !seed.placement && seed.disk!==undefined){
            seed.intent={base:b,sample:{value:seed.disk,generation:0,diskGeneration:0},target:b.kind==='note'?'':{hash:hex(await sha256(new Uint8Array())),size:0,chunks:[]},installed:false};
        }
        await store(seed);
    }
    return Object.assign(submit,{priorSeeds});
}
