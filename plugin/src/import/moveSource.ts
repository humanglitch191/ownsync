import {legacyItemId} from '../legacyItemId';
import * as P from '../../../protocol/ownsync';
import {ItemSeal,validVaultPath,type Opened,type Value} from '../engine/client/seal';
import type {VaultKeys} from '../keys';
import {base64,unbase64,type Position,type Snapshot,type Stage} from './move';
import {openDevice} from './store';
import {noteText} from './yState';
import {verifyAttachment} from './attachment';
import {recentlyDeleted} from './export';
import type {LegacyPrivateSource} from './backup';
import {isLegacyRef,isRecord,type Row,type NoteRow} from './legacyTypes';

export type RecordData={kind:'note';row:NoteRow;state:string}|{kind:'attachment';row:Row};
export type CutRecord=RecordData & {inc:string;op:string;hash?:string};
const utf8=new TextEncoder();
const decode=(raw:Uint8Array):unknown=>JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
export class MoveCuts {
    constructor(private keys:VaultKeys,private generation:number,private epoch:number) {}
    private aad(item:string,part:string) {
        return utf8.encode(JSON.stringify(['ownsync/move',P.hex(this.keys.vaultId),this.generation,this.epoch,item,part]));
    }
    private async key(){
        const vmk=this.keys.keyFor(this.epoch);
        if(!vmk)throw Error('Missing move epoch key.');
        return P.engineKey(vmk,this.keys.vaultId,'move-cut');
    }
    private async encrypt(item:string,part:string,data:Uint8Array){
        const nonce=P.randomBytes(12);
        return P.concat(nonce,await P.sealAead(await this.key(),nonce,data,this.aad(item,part)));
    }
    private async decrypt(item:string,part:string,data:Uint8Array){
        return P.openAead(await this.key(),data.subarray(0,12),data.subarray(12),this.aad(item,part));
    }
    async seal(item:string,record:CutRecord) {
        const raw=utf8.encode(JSON.stringify(record)),parts:{id:string;sealed:string}[]=[];
        if(raw.length<=P.PART_SIZE)return {cut:base64(await this.encrypt(item,'',raw)),parts};
        for(let offset=0;offset<raw.length;offset+=P.PART_SIZE){
            const id=P.hex(P.randomBytes(16));
            parts.push({id,sealed:base64(await this.encrypt(item,id,raw.subarray(offset,offset+P.PART_SIZE)))});
        }
        return {cut:base64(await this.encrypt(item,'',utf8.encode(JSON.stringify(parts.map(p=>p.id))))),parts};
    }
    async open(item:string,raw:Uint8Array,get:(id:string)=>Promise<Uint8Array>):Promise<CutRecord>{
        let record=decode(await this.decrypt(item,'',raw));
        if(Array.isArray(record)){
            const parts=[];
            for(const id of record){
                if(typeof id!=='string'||!/^[a-f0-9]{32}$/.test(id))throw Error('Invalid cut part.');
                parts.push(await this.decrypt(item,id,await get(id)));
            }
            record=decode(P.concat(...parts));
        }
        if(!isCutRecord(record) || legacyItemId(record.kind==='note'?record.row.id:record.row.file)!==item)
            throw Error('Invalid cut identity.');
        if(record.kind==='note')noteText(unbase64(record.state));
        return record;
    }
}

function isCutRecord(record:unknown):record is CutRecord {
    if(!isRecord(record) || typeof record.inc!=='string' || !/^[a-f0-9]{32}$/.test(record.inc) ||
        typeof record.op!=='string' || record.hash!==undefined && typeof record.hash!=='string' || !isRecord(record.row))return false;
    const row=record.row;
    if(typeof row.path!=='string' || typeof row.file!=='string' || !row.file || typeof row.seq!=='number' ||
        row.deleted!==null && typeof row.deleted!=='number' || row.epoch!==undefined && typeof row.epoch!=='number')return false;
    if(record.kind==='note')return row.kind==='note' && typeof row.id==='string' && !!row.id &&
        typeof record.state==='string' && (row.snapshot===undefined || typeof row.snapshot==='string') &&
        (row.vector===undefined || typeof row.vector==='string');
    return record.kind==='attachment' && isLegacyRef(row.bytes) && (row.mtime===null || typeof row.mtime==='number');
}

export function canUseImplicitFileCursor(c:{migrated?:unknown;noteMeta?:unknown},confirmedFiles:number):boolean {
    // 0.2.6 persists table metadata only when its cursor or intent changes.
    return confirmedFiles===0 && c.migrated===true && isRecord(c.noteMeta) && c.noteMeta.noteAuthority===true;
}

export async function moveSnapshot(source:LegacyPrivateSource,keys:VaultKeys,sealer:ItemSeal,cuts:MoveCuts,expected:Position,
    attachmentBytes:(row:Row)=>Promise<Uint8Array|undefined>, frozen?:{delta:import('./frozen').FrozenDelta; start:Position}):Promise<Snapshot>{
    const device=await openDevice(source.factory,source.vaultId);
    const items:Snapshot['items']=new Map();
    async function add(id:string,data:RecordData,value:Value|null){
        const item=legacyItemId(id);
        if(items.has(item))throw Error('Duplicate legacy identity.');
        const fingerprint=P.hex(await P.sha256(utf8.encode(JSON.stringify(data))));
        items.set(item,{path:data.row.deleted===null?data.row.path:undefined,fingerprint,seal:async(seq,inc)=>{
            const pieces:NonNullable<Stage['pieces']>=[];
            const deletedAt=data.row.deleted;
            const seal=async(rev:number,content:Value|null)=>{
                const op=P.hex(P.randomBytes(16)),deleted=rev===2;
                const head:Opened={vault:sealer.vault,item,kind:data.kind,version:1,epoch:keys.epoch,incarnation:inc,
                    rev,op,deleted,path:data.row.path,content,last:{},...(deleted?{deletedFrom:1}:{})};
                const put=await sealer.put({item,inc,op,epoch:keys.epoch,expect:rev-1,path:head.path,deleted,
                    hold:false,release:[],chunks:[],head,keep:[]},async p=>{pieces.push({id:p.id,sealed:base64(p.sealed)})});
                return {op,path:put.path,sealed:base64(put.head),chunks:put.chunks};
            };
            const head=await seal(deletedAt===null?1:2,deletedAt===null?value:null);
            const record={...data,inc,op:head.op,...(value && typeof value!=="string"?{hash:value.hash}:{})};
            const opened=await cuts.seal(item,record);
            const recent=deletedAt!==null && recentlyDeleted(deletedAt,Date.now()).remaining>0;
            if(recent && value===null)throw Error('Missing recently deleted contents of '+data.row.path);
            return {record,pieces,parts:opened.parts,notes:[{...head,item,inc,seq,deleted:deletedAt!==null,
                ...(deletedAt!==null?{deletedAt}:{}),...(recent?{recent:{at:deletedAt,...await seal(1,value)}}:{}),
                cut:opened.cut,parts:opened.parts.map(p=>p.id)}]};
        }});
    }
    try{
        const c=await device.catalog(), local=frozen?.start??expected;
        const filesCaughtUp=c.table===undefined?local.files===0 && canUseImplicitFileCursor(c,expected.files):c.table?.cursor===local.files;
        if(!c.stream || !c.noteMeta?.noteAuthority || !c.migrated || c.stream.cursor!==local.docs || !filesCaughtUp ||
            keys.state.pending || keys.state.fork || keys.state.removed ||
            keys.state.head?.number!==expected.membership-1 || keys.state.head.epoch!==keys.epoch)
            throw Error('Start from a device that has caught up.');
        const ids=new Set([...c.noteIds,...c.attachmentIds,...(frozen?.delta.rows.keys()??[]),...(frozen?.delta.states.keys()??[])]);
        for(const id of ids){
            if(id==='index')continue;
            const note=await device.confirmedNote(id);
            const row=frozen?.delta.rows.get(id)??note.row??(await device.attachment(id)).row;
            // A private creation has no accepted placement. Its ordinary save follows publication.
            if(!row)continue;
            if(!validVaultPath(row.path)){
                if(row.deleted===null)source.leftInPlace?.(row.path);
                continue;
            }
            if('kind' in row){
                const state=frozen?.delta.states.get(id)??note.body;
                if(!state)throw Error('Missing note body for '+row.path);
                await add(id,{kind:'note',row,state:base64(state)},noteText(state));
            }else{
                let value:Value|null=null;
                if(row.deleted===null || recentlyDeleted(row.deleted,Date.now()).remaining){
                    const bytes=await attachmentBytes(row);
                    if(!bytes || !await verifyAttachment(row.bytes,bytes,source.naming))throw Error('Incomplete backed-up attachment '+row.path);
                    value={hash:P.hex(await P.sha256(bytes)),size:bytes.length,chunks:row.bytes.c,legacy:{u:row.bytes.u,s:row.bytes.s}};
                }
                await add(id,{kind:'attachment',row},value);
            }
        }
        return {position:{docs:expected.docs,files:expected.files,membership:expected.membership},items};
    }finally{device.close()}
}
