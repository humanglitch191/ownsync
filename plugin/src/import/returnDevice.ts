import {validVaultPath} from '../engine/client/seal';
import {legacyItemId} from '../legacyItemId';
import type {recoverySaves} from './recoverySaves';
import {hex,nameKey,sha256} from '../../../protocol/ownsync';
import type {VaultKeys} from '../keys';
import {writeReturningBackup,type LegacyPrivateSource} from './backup';
import type {BackupDestination} from './writer';
import {openDevice} from './store';
import {foldPath,inspectNote} from './file';
import {planAttachment} from './attachment';
import {memberProof,unbase64,type MoveStatus} from './move';
import {noteText} from './yState';
import {MoveCuts,type CutRecord} from './moveSource';

export type Replay =
    | {kind:'note';cut:CutRecord|null;plan:Awaited<ReturnType<typeof inspectNote>>}
    | {kind:'attachment';cut:CutRecord|null;plan:Awaited<ReturnType<typeof planAttachment>>}
    | {kind:'left in place';cut:CutRecord;agrees:boolean}
    | {kind:'private file';path:string;bytes:Uint8Array}
    | {kind:'private editor';path:string;text:string};
export interface ReturnPort {
    source:LegacyPrivateSource; destination:BackupDestination; keys:VaultKeys;
    // Membership and epoch at status.cut.membership, verified from the existing chain.
    epoch:number; roster:Parameters<typeof memberProof>[4];
    status():Promise<MoveStatus>;
    list(generation:number,after:string):Promise<string[]>;
    read(generation:number,op:'cut'|'part',id:string):Promise<Uint8Array>;
    // Resolve only after the ordinary engine save/checked placement is committed.
    // On restart, use the operation identity in the ordinary save's last-writer record.
    submit:((change:Replay)=>Promise<void>) & Partial<Pick<ReturnType<typeof recoverySaves>,'priorSeeds'>>;
    done(generation:number,id:string,proof:string):Promise<void>;
}
export async function returnDevice(port:ReturnPort) {
    const s=await port.status(), id=hex(port.keys.me.id);
    const member=s.waiting.find(m=>m.id===id);
    if(!s.engine || s.phase!=='waiting' || !member)return false;
    const backup=await writeReturningBackup(port.source,port.destination);
    if(backup.state!=='verified')throw Error(backup.reason);
    const proof=await memberProof(port.keys,s.generation,port.epoch,member.grant,port.roster);
    await recoverCut(port,s);
    await port.done(s.generation,id,proof);
    return true;
}
// The claimant already verified the full backup and delta. It seeds the same
// ordinary item records before the host enumerates existing files.
export async function recoverCut(port:Pick<ReturnPort,'source'|'epoch'|'keys'|'list'|'read'|'submit'>,s:MoveStatus){
    const codec=new MoveCuts(port.keys,s.generation,port.epoch);
    const records=new Map<string,CutRecord>();
    let after='';
    for(;;){
        const page=await port.list(s.generation,after);
        if(!page.length)break;
        for(const item of page){
            if(typeof item!=='string'||!/^[a-f0-9]{32}$/.test(item)||item<=after)throw Error('Incomplete move inventory.');
            records.set(item,await codec.open(item,await port.read(s.generation,'cut',item),p=>port.read(s.generation,'part',p)));
            after=item;
        }
    }
    await replayRecords(port.source,records,port.submit);
}
export async function replayRecords(source:LegacyPrivateSource,records:Map<string,CutRecord>,submit:ReturnPort['submit'],complete=true){
    const prior=await submit.priorSeeds?.();
    const db=await openDevice(source.factory,source.vaultId);
    try{
        const c=await db.catalog(), projection=c.migrated?undefined:await db.preTable(await nameKey(source.naming.first,source.naming.vault));
        const noteIds=new Set(c.noteIds),files=new Set(c.attachmentIds);
        for(const key of projection?.keys()??[]){
            if(key.startsWith('table/note-state/'))noteIds.add(key.slice(17));
            if(key.startsWith('table/legacy/'))files.add(key.slice(13));
        }
        const liveNotePaths=new Set<string>();
        for(const record of records.values())if(record.kind==='note' && record.row.deleted===null)liveNotePaths.add(foldPath(record.row.path));
        const remaining=new Map((await source.files.list()).filter(f=>{
            if(validVaultPath(f.path))return true;
            source.leftInPlace?.(f.path);return false;
        }).map(f=>[f.path,f]));
        const editors=new Map([...source.editors()].filter(e=>validVaultPath(e.path)).map(e=>[e.view,e]));
        for(const note of noteIds){
            const item=legacyItemId(note),record=records.get(item);
            if(record?.kind==='note' && record.row.id!==note)throw Error('Conflicting legacy note identity.');
            const cut=record?.kind==='note'?{id:note,file:record.row.file,path:record.row.path,
                deleted:record.row.deleted!==null,snapshot:record.row.snapshot,vector:record.row.vector,state:unbase64(record.state)}:record||!complete?undefined:null;
            const n=await db.note(note,projection,c.outbox.filter(e=>e.doc===note));
            const path=n.entry?.diskPath??n.oldMeta?.diskPath??n.entry?.row?.path;
            // A settled local deletion can retain its old path in the row and baseline.
            // The frozen live note, not that tombstone, owns any file now at that name.
            const reusedPath=cut?.deleted && n.entry?.row?.deleted!=null && liveNotePaths.has(foldPath(cut.path))?cut.path:undefined;
            const views=[...editors.values()].filter(e=>e.path===path && (reusedPath===undefined || foldPath(e.path)!==foldPath(reusedPath)));
            const endpoints=[path,n.entry?.basePath,n.entry?.change?.path,n.intendedWrite?.path,n.intendedWrite?.kind==='move'?n.intendedWrite.from:undefined];
            if([path,n.entry?.change?.path,n.entry?.inFlight?.change?.path,n.intendedWrite?.path,n.entry?.row?.path].some(p=>p!==undefined && !validVaultPath(p)))continue;
            const oversized=endpoints.find(p=>p && (remaining.get(p)?.size??0)>(source.snapshotJsonLimit??Infinity)), e=n.entry;
            const queued=n.queue.length || e?.unpublished || e?.change || e?.inFlight || e?.needsInitialPublish;
            if(oversized && (queued || e?.heldText!==undefined || e?.intended || n.intendedWrite || e?.needsSnapshotPublish ||
                e?.firstTextPending || e?.editor==='owed-doc' || e?.editor==='owed-recover' || n.oldMeta?.owed || n.oldMeta?.writing))
                throw Error(oversized+' has changes waiting to sync and is too large to move on this device. Move this vault on a computer first.');
            if(oversized)continue;
            const plan=await inspectNote(n,source.files,cut,views.map(e=>e.text),reusedPath);
            const restorePath=plan.placementPlan.kind==='restore'?plan.placementPlan.path:undefined;
            if(reusedPath && (restorePath!==undefined && foldPath(restorePath)===foldPath(reusedPath) || restorePath===undefined && plan.action.kind==='edit' && plan.action.revive)){
                const texts=plan.action.kind==='edit'?[plan.action.text]:
                    plan.action.kind==='no provable base: clash copy'?plan.action.texts:
                    plan.localText===undefined?[]:[plan.localText];
                plan.action={kind:'no provable base: clash copy',reason:'The deleted note’s path is now owned by another note.',texts};
                plan.placementPlan={kind:'none'};
            }
            for(const [p,file] of plan.observations)if(file.kind==='text')remaining.delete(p);
            for(const e of views)editors.delete(e.view);
            if(!complete && !record && plan.action.kind==='no provable base: clash copy'){
                // With no cut, the old replica by itself is not evidence of an offline edit.
                const texts=new Set<string>(), old=prior?.get(item);
                if(plan.file.kind==='text' && plan.fileEdit!=='none' && plan.file.text!==plan.localText)texts.add(plan.file.text);
                for(const text of plan.editors)if(text!==plan.confirmed && text!==plan.localText)texts.add(text);
                if(n.entry?.heldText!==undefined)texts.add(n.entry.heldText);
                if(n.entry?.intended)texts.add(noteText(n.entry.intended));
                if(n.intendedWrite?.kind==='write')texts.add(n.intendedWrite.text);
                if(queued)
                    if(plan.localText!==undefined)texts.add(plan.localText);
                if(old)for(const value of [old.mine,old.disk,old.base.content,...old.pins.map(p=>p.content)])if(typeof value==='string')texts.delete(value);
                // Startup reads the file again. A previously seeded item already owns
                // that path and will save or preserve a change made since the lost reply.
                if(old && plan.file.kind==='text' && (old.base.path===path || old.placement?.path===path || old.previousPath===path))
                    texts.delete(plan.file.text);
                plan.action.texts=[...texts];
                if(!texts.size)continue;
            }
            await submit({kind:'note',cut:record??null,plan});
        }
        for(const file of files){
            const item=legacyItemId(file),record=records.get(item);
            if(record?.kind==='attachment' && record.row.file!==file)throw Error('Conflicting legacy attachment identity.');
            const cut=record?.kind==='attachment'?record.row:record||!complete?undefined:null;
            const a=await db.attachment(file,projection);
            const path=a.local?.path??a.pending?.request.data.path??a.legacy?.path??a.row?.path;
            if(path!==undefined && !validVaultPath(path))continue;
            const stat=path?remaining.get(path):undefined;
            if(stat && stat.size>(source.snapshotJsonLimit??Infinity)){
                remaining.delete(stat.path);
                if(record?.kind==='attachment' && record.row.deleted===null && record.row.path===stat.path){
                    const obs=a.observed;
                    const agrees=obs?.path===stat.path && obs.size===stat.size && obs.mtime===stat.mtime && obs.hash===record.row.bytes.h;
                    await submit({kind:'left in place',cut:record,agrees});
                }
                continue;
            }
            const bytes=path && remaining.has(path)?await source.files.readBinary(path):undefined;
            const plan=await planAttachment(a,path&&bytes?{kind:'bytes',path,bytes}:{kind:'missing'},cut,db.stagedBytes,source.naming);
            if(path)remaining.delete(path);
            if(!complete && !record){
                if(!plan.staged && (plan.current===undefined || plan.current===(plan.confirmed?.h??a.legacy?.bytes.h??a.row?.bytes.h)))continue;
                const old=prior?.get(item);
                if(old && !plan.staged && (old.base.path===path || old.placement?.path===path || old.previousPath===path))continue;
                if(old && !plan.staged && bytes){
                    const hash=hex(await sha256(bytes));
                    if([old.disk,old.mine,old.base.content,...old.pins.map(p=>p.content)].some(v=>v && typeof v==='object' && v.hash===hash))continue;
                }
            }
            await submit({kind:'attachment',cut:record??null,plan});
        }
        for(const [path,stat] of remaining)if(stat.size<=(source.snapshotJsonLimit??Infinity) && path.toLowerCase().endsWith('.md'))
            await submit({kind:'private file',path,bytes:await source.files.readBinary(path)});
        for(const e of editors.values())await submit({kind:'private editor',path:e.path,text:e.text});
    }finally{db.close()}
}
