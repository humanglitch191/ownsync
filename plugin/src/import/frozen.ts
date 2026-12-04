import {isLegacyItemId} from '../legacyItemId';
import * as P from '../../../protocol/ownsync';
import {decodeServer,encodeClient,type ClientFrame,type ServerFrame} from '../../../server/src/wire';
import {visiblePath} from '../core/table/path';
import type {VaultKeys} from '../keys';
import type {Position} from './move';
import {isLegacyRef,isRecord,type Row,type NoteRow} from './legacyTypes';
import {openDevice} from './store';

export interface FrozenDelta {
    rows:Map<string,NoteRow|Row>;
    states:Map<string,Uint8Array>;
}
export async function frozenReads(host:string,keys:VaultKeys,frozen=true){
    const url=new URL('/vault/'+P.hex(keys.vaultId),host);
    url.protocol=url.protocol==='https:'?'wss:':'ws:';
    url.search=frozen?'?engine=2&move=read&multipart=1':'?multipart=1';
    const token=await keys.token(), ws=new WebSocket(url);ws.binaryType='arraybuffer';
    const queue:ServerFrame[]=[];
    let wake:(()=>void)|undefined,closed=false;
    ws.onmessage=(e:MessageEvent<unknown>)=>{try{
        if(!(e.data instanceof ArrayBuffer))throw Error('Expected a binary frozen frame.');
        queue.push(decodeServer(new Uint8Array(e.data)));
    }catch{closed=true;ws.close()}wake?.()};
    ws.onclose=ws.onerror=()=>{closed=true;wake?.()};
    async function next(){
        while(!queue.length){if(closed)throw Error('Frozen reader disconnected.');await new Promise<void>(r=>{wake=r})}
        return queue.shift()!;
    }
    function send(frame:ClientFrame){ws.send(encodeClient(frame))}
    async function page(start:number,table:boolean,end:number,receive:(frame:ServerFrame)=>Promise<void>){
        if(start===end)return;
        let after=start;
        for(;;){
            send(table?{t:'since',after}:{t:'subscribe',after});
            for(;;){
                const f=await next();
                if(f.t===(table?'tableMore':'more') && 'seq' in f){
                    if(f.seq<=after || f.seq>end)throw Error('Invalid frozen page.');
                    after=f.seq;break;
                }
                if(f.t===(table?'tableSynced':'synced') && 'seq' in f){
                    if(f.seq!==end)throw Error('Frozen cursor mismatch.');
                    return;
                }
                await receive(f);
            }
        }
    }
    try{
        await new Promise<void>((resolve,reject)=>{ws.onopen=()=>resolve();ws.onerror=()=>reject(Error('Cannot open frozen reader.'))});
        send({t:'hello',token});send({t:'table'});
        let format=await next();while(format.t==='multipart')format=await next();
        if(format.t!=='format'||!format.table)throw Error('Expected the frozen table.');
        return {
            close:()=>ws.close(),
            chunk:async(name:Uint8Array)=>{
                send({t:'get',name});const f=await next();
                if((f.t!=='chunk'&&f.t!=='missing')||P.hex(f.name)!==P.hex(name))throw Error('Wrong frozen attachment.');
                return f.t==='chunk'?f.envelope:undefined;
            },
            async delta(start:Position,cut:Position,device:Awaited<ReturnType<typeof openDevice>>):Promise<FrozenDelta>{
                if(start.membership!==cut.membership || start.files>cut.files || start.docs>cut.docs)throw Error('Frozen positions disagree.');
                const rows=new Map<string,NoteRow|Row>(),states=new Map<string,Uint8Array>();
                const first=keys.keyFor(0)!;
                await page(start.files,true,cut.files,async f=>{
                    if(f.t!=='row')throw Error('Expected frozen placement.');
                    const w=f.row, opened=await P.openEnvelope(w.record,keys.vaultId,w.file,keys.keyFor);
                    if(opened.epoch!==keys.epoch)throw Error('Unverified placement epoch.');
                    const data:unknown=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(opened.plaintext));
                    if(!isRecord(data))throw Error('Invalid frozen placement.');
                    // Retain legacy-valid placements here. A frozen rename to an unsupported name
                    // must supersede the previously staged path before moveSnapshot filters it.
                    if(!visiblePath(data.path)||P.hex(await P.tablePathKey(await P.nameKey(first,keys.vaultId),data.path))!==P.hex(w.pathkey))throw Error('Invalid frozen path: '+String(data.path));
                    const coords={seq:w.seq,file:P.hex(w.file),epoch:opened.epoch,deleted:w.deleted};
                    if(opened.kind===P.KIND.noteRecord && w.version===null && data.kind==='note' && isLegacyItemId(data.id)
                        && (data.snapshot===undefined||typeof data.snapshot==='string') && (data.vector===undefined||typeof data.vector==='string')
                        && (w.deleted===null?data.snapshot===undefined&&data.vector===undefined:(data.snapshot===undefined)!==(data.vector===undefined))){
                        rows.set(data.id,{...data,kind:data.kind,id:data.id,path:data.path,...(data.snapshot===undefined?{}:{snapshot:data.snapshot}),
                            ...(data.vector===undefined?{}:{vector:data.vector}),...coords});return;
                    }
                    if(opened.kind!==P.KIND.attachmentRecord || !w.version || !isLegacyRef(data.bytes) || (data.mtime!==null && typeof data.mtime!=='number') || data.deleted!==undefined && data.deleted!==(w.deleted!==null) ||
                        P.hex(await P.versionTag(first,keys.vaultId,data.bytes.u))!==P.hex(w.version))throw Error('Invalid frozen attachment row.');
                    rows.set(coords.file,{path:data.path,bytes:data.bytes,mtime:data.mtime,...coords});
                });
                let group:{tag:string;id:string;last:number;count:number;parts:Uint8Array[]}|undefined;
                await page(start.docs,false,cut.docs,async f=>{
                    if(f.t!=='entry')throw Error('Expected frozen document.');
                    let {kind,epoch,plaintext,deviceId}=await P.openEnvelope(f.envelope,keys.vaultId,f.doc,keys.keyFor);
                    if(epoch!==keys.epoch)throw Error('Unverified document epoch.');
                    if(kind===P.KIND.updatePart){
                        const p=P.parsePart(plaintext),tag=P.hex(f.doc)+P.hex(deviceId);
                        if(!group && p.index===0)group={tag,id:p.groupId,last:f.seq-1,count:p.count,parts:[]};
                        if(!group||group.tag!==tag||group.id!==p.groupId||group.count!==p.count||group.last+1!==f.seq||p.index!==group.parts.length ||
                            !p.bytes.length||p.bytes.length>P.PART_SIZE||p.index+1<p.count&&p.bytes.length!==P.PART_SIZE)throw Error('Incomplete frozen note.');
                        group.parts.push(p.bytes);group.last=f.seq;
                        if(group.parts.length<group.count)return;
                        const whole=P.concat(...group.parts);kind=whole[0]!;plaintext=whole.subarray(1);group=undefined;
                    }else if(group)throw Error('Incomplete frozen note.');
                    if(kind!==P.KIND.snapshot && kind!==P.KIND.update)throw Error('Invalid frozen document.');
                    const {docId,update}=P.unpackEntry(plaintext);
                    if(P.hex(await P.docTag(keys.vmk,keys.vaultId,docId))!==P.hex(f.doc))throw Error('Wrong frozen document.');
                    const base=states.get(docId)??(docId==='index'?(await device.catalog()).indexState:(await device.confirmedNote(docId)).body);
                    states.set(docId,mergeUpdates(base,update));
                });
                if(group)throw Error('Incomplete frozen note.');
                return {states,rows};
            }
        };
    }catch(error){ws.close();throw error}
}
import * as Y from 'yjs';
function mergeUpdates(base:Uint8Array|undefined,update:Uint8Array) {
    const doc=new Y.Doc();
    try{
        if(base)Y.applyUpdate(doc,base);
        Y.applyUpdate(doc,update);
        if(doc.store.pendingDs || doc.store.pendingStructs)throw Error('Incomplete frozen Yjs state.');
        return Y.encodeStateAsUpdate(doc);
    }finally{doc.destroy()}
}
