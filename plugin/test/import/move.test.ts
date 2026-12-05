import test from 'node:test';
import assert from 'node:assert/strict';
import * as P from '../../../protocol/ownsync';
import type {VaultKeys} from '../../src/keys';
import {driveMove,MoveHttpError,type Snapshot,type MoveJournal,type MoveStatus} from '../../src/import/move';
import {moveEndpoint} from '../../src/import/moveVault';
import {MoveCuts} from '../../src/import/moveSource';
import {ItemSeal,OpenBudget,type Opened} from '../../src/engine/client/seal';
import {MAX_CHUNK} from '../../../server/src/wire';

const id=(i:number)=>i.toString(16).padStart(32,'0');
async function rig() {
    const keys={me:{id:P.randomBytes(16)},vaultId:P.randomBytes(16),epoch:0,state:{}} as unknown as VaultKeys;
    Object.assign(keys.state,{head:{number:0,epoch:0,members:[keys.me]}});
    const pos={docs:2,files:2,membership:1};
    let status:MoveStatus={generation:0,batch:0,tip:'',mine:false,phase:'idle',engine:false,waiting:[],hasBackedHistory:false,...pos};
    let journal:MoveJournal|undefined, holder='',kill='',limit=false,offline=false,cancel=false,verified=false,publishes=0;
    const staged=new Map<string,string>(),requests:string[]=[];
    const source=new Map([[id(1),'first'],[id(2),'second']]);
    function snapshot(s:MoveStatus):Snapshot {
        const position=s.cut??pos;
        return {position,items:new Map([...source].map(([item,value])=>[item,{fingerprint:value,
            async seal(seq,inc){return {notes:[{item,seq,inc,deleted:false,op:id(seq),sealed:value,chunks:[],cut:value,path:'0'.repeat(64)}]}}}]))};
    }
    const port={keys,journal:{
        load:async()=>structuredClone(journal),save:async(j:MoveJournal)=>{journal=structuredClone(j)},clear:async()=>{journal=undefined}},
        async backup(){verified=true;return {state:'verified' as const,location:'/tmp/test',required:0}},
        snapshot:async(s:MoveStatus)=>snapshot(s),async send(body:string){
            const r=JSON.parse(body);
            if(offline)throw Error('process stopped');
            if(r.op==='status')return {...status,mine:holder!=='' && holder===r.holder};
            if(r.op==='claim'){
                assert.ok(verified);assert.equal(r.generation,status.generation);holder=r.holder;
                status={...status,generation:1,phase:'stage',mine:true};
            }else if(r.op==='stage'){
                assert.equal(journal?.stages[0],body);
                assert.equal(r.parent,status.tip);assert.equal(r.batch,status.batch);
                if(limit){limit=false;throw Error('daily reserve')}
                for(const id of r.remove??[])staged.delete(id);
                for(const n of r.notes??[])staged.set(n.item,n.sealed);
                status={...status,batch:status.batch+1,tip:P.hex(await P.sha256(new TextEncoder().encode(body)))};
                requests.push(body);
                if(cancel){status={...status,phase:'cancelled',mine:false};holder='';offline=true;throw Error('cancelled')}
            }else if(r.op==='freeze'){
                status={...status,phase:'frozen',cut:{...pos}};
            }else if(r.op==='publish'){
                assert.equal(r.count,staged.size);assert.deepEqual([...staged].sort(),[...source].sort());
                status={...status,engine:true,phase:'waiting',mine:false};publishes++;
            }else if(r.op==='reclaim'){staged.clear();status={...status,phase:'idle'}}
            if(r.op===kill){kill='';offline=true;throw Error('process stopped')}
            return status;
        }};
    return {port,source,staged,requests,interrupt:(op:string)=>{kill=op},resume:()=>{offline=false},quota:()=>{limit=true},
        cancel:()=>{cancel=true},publishes:()=>publishes};
}
for(const op of ['claim','stage','freeze','publish'])test('recover after '+op+' commits without an answer',async()=>{
    const r=await rig();r.interrupt(op);
    await assert.rejects(driveMove(r.port),/process stopped/);r.resume();
    if(op==='stage')r.source.set(id(1),'newer text');
    assert.equal(await driveMove(r.port),'Vault moved.');assert.equal(r.publishes(),1);
    assert.deepEqual([...r.staged].sort(),[...r.source].sort());
});
test('quota leaves pending bytes intact and cancellation clears unpublished staging',async()=>{
    const r=await rig();r.quota();
    assert.match(await driveMove(r.port),/midnight UTC/);
    const body=(await r.port.journal.load())!.stages[0];assert.ok(body);
    assert.equal(await driveMove(r.port),'Vault moved.');assert.equal(r.requests[0],body);
    const cancelled=await rig();cancelled.cancel();await assert.rejects(driveMove(cancelled.port));cancelled.resume();
    assert.match(await driveMove(cancelled.port),/cancelled/);assert.equal(cancelled.staged.size,0);
});
test('moved attachment opens original epoch pieces on another device after rotation and edits use new chunks',async()=>{
    const ring=[P.randomBytes(32),P.randomBytes(32)],vault=P.randomBytes(16);
    const keys={vaultId:vault,epoch:1,keyFor:(e:number)=>ring[e],state:{}} as unknown as VaultKeys;
    const stored=new Map<string,Uint8Array>(),plain=new Map<string,Uint8Array>();
    const port={read:async(n:string)=>plain.get(n),write:async(n:string,b:Uint8Array)=>{plain.set(n,b)},
        received:{read:async(_r:unknown,n:string)=>plain.get(n),write:async(_r:unknown,n:string,b:Uint8Array)=>{plain.set(n,b)},
            file:async()=>undefined,remove:async()=>{}}};
    const a=new ItemSeal(keys,port,new OpenBudget(16*MAX_CHUNK)),b=new ItemSeal(keys,port,new OpenBudget(16*MAX_CHUNK));
    const bytes=new Uint8Array(MAX_CHUNK+1);bytes.set([42,255]);bytes[MAX_CHUNK]=7;
    const u=id(1),chunks=[];
    for(let offset=0;offset<bytes.length;offset+=MAX_CHUNK){
        const part=bytes.subarray(offset,offset+MAX_CHUNK),name=await P.scopedChunkName(ring[0]!,vault,u,chunks.length,part);
        stored.set(P.hex(name),await P.sealEnvelope({vmk:ring[0]!,vaultId:vault,docId:name,kind:P.KIND.chunk,epoch:0,deviceId:P.randomBytes(16),plaintext:part}));
        chunks.push(P.hex(name));
    }
    const content={size:bytes.length,hash:P.hex(await P.sha256(bytes)),chunks,legacy:{u,s:1 as const}};
    const h:Opened={vault:a.vault,kind:'attachment',item:id(2),incarnation:id(3),op:id(4),version:1,rev:1,epoch:1,
        path:'image.bin',deleted:false,last:{},content};
    const p=await a.put({head:h,item:h.item,inc:h.incarnation,op:h.op,epoch:1,expect:0,path:h.path,deleted:false,keep:[],release:[],hold:false,chunks},async()=>{throw Error('Reuploaded existing bytes')});
    // Enough for the assembled bytes, plaintext and one sealed piece, but not its decryption copy.
    const tight=new ItemSeal(keys,port,new OpenBudget(bytes.length+2*MAX_CHUNK+p.head.length*3));
    let fetched=0;
    await assert.rejects(tight.open({...p,seq:1,at:1,rev:1},0,async n=>{fetched++;return stored.get(n)!}),/too large/i);
    assert.equal(fetched,0);
    assert.equal(plain.size,0);
    const opened=await b.open({...p,seq:1,at:1,rev:1},0,async n=>stored.get(n)!);
    assert.deepEqual(opened.content,content);
    assert.deepEqual(await b.attachment(content),bytes);
    const edited=await b.stageAttachment(Uint8Array.of(43));assert.equal(edited.legacy,undefined);
    const cut=new MoveCuts(keys,1,1),root=await cut.seal(id(2),{kind:'attachment',inc:id(3),op:id(4),hash:content.hash,
        row:{file:id(2),path:'image.bin',seq:1,bytes:{h:'',c:chunks,n:bytes.length,u,s:1},mtime:null,deleted:null}});
    await assert.rejects(cut.open(id(4),Uint8Array.from(atob(root.cut),c=>c.charCodeAt(0)),async()=>new Uint8Array()));
});
test('a damaged or reordered cut part prevents recovery before the member can acknowledge',async()=>{
    const key=P.randomBytes(32), keys={vaultId:P.randomBytes(16),keyFor:()=>key} as unknown as VaultKeys;
    const cut=new MoveCuts(keys,1,0);
    const record={kind:'attachment' as const,inc:id(4),op:id(5),row:{file:id(3),path:'photo.jpg',seq:1,mtime:null,
        deleted:null,bytes:{h:id(6),u:id(7),n:0,c:[]}}};
    // The long payload drives the cut manifest through the ordinary split path.
    const large={...record,row:{...record.row,path:'x'.repeat(P.PART_SIZE*2)}};
    const sealed=await cut.seal(id(3),large);
    const raw=Buffer.from(sealed.cut,'base64'), bodies=new Map(sealed.parts.map(p=>[p.id,Buffer.from(p.sealed,'base64')]));
    const open=(read:(name:string)=>Promise<Uint8Array>)=>cut.open(id(3),raw,read);
    assert.deepEqual(await open(async name=>bodies.get(name)!),large);
    const last=sealed.parts[sealed.parts.length-1]!;
    const damaged=bodies.get(last.id)!.slice();damaged[damaged.length-1]=damaged[damaged.length-1]!^1;
    await assert.rejects(open(async name=>name===last.id?damaged:bodies.get(name)!));
    await assert.rejects(open(async()=>bodies.get(sealed.parts[0]!.id)!));
});
test('the losing claimant replays as a returning member even with a journal for the same generation',async()=>{
    const r=await rig();r.interrupt('claim');await assert.rejects(driveMove(r.port));r.resume();
    const journal=(await r.port.journal.load())!;
    let returned=false;
    assert.equal(await driveMove({...r.port,send:async body=>({...await r.port.send(body),engine:true,phase:'waiting',
        generation:journal.generation,waiting:[{id:P.hex(r.port.keys.me.id),grant:'from winner'}]}),
        installed:async()=>{throw Error('Wrong claimant inventory')},returning:async()=>{returned=true}}),'Vault moved.');
    assert.ok(returned);assert.equal(await r.port.journal.load(),undefined);
});

test('Move status refusal keeps backup and journal untouched and allows retry',async()=>{
    const {port,publishes}=await rig();
    const send=port.send.bind(port), requests:string[]=[];
    let refused=true;
    const keys=Object.assign(port.keys,{token:async()=>new Uint8Array(32)});
    const endpoint=moveEndpoint('https://worker.test',keys,async (_url,bytes)=>{
        const body=new TextDecoder().decode(bytes.subarray(32));
        requests.push(JSON.parse(body).op);
        return refused?{status:401,bytes:new TextEncoder().encode('Unauthorized')}:
            {status:200,bytes:new TextEncoder().encode(JSON.stringify(await send(body)))};
    });
    let backupCalls=0;
    const backup=port.backup.bind(port);
    const run=()=>driveMove({...port,send:endpoint.send,backup:async()=>{
        backupCalls++;
        return backup();
    }});
    await assert.rejects(run(),error=>error instanceof MoveHttpError && error.status===401);
    assert.deepEqual(requests,['status']);
    assert.equal(backupCalls,0);
    assert.equal(await port.journal.load(),undefined);
    assert.equal(publishes(),0);
    refused=false;
    assert.equal(await run(),'Vault moved.');
    assert.equal(backupCalls,1);
    assert.equal(publishes(),1);
});

test('A refusal during Move preserves the staged journal for the next attempt',async()=>{
    const {port,publishes}=await rig();
    const send=port.send.bind(port), requests:string[]=[];
    const refusal=new MoveHttpError(401,'unauthorized');
    let refused=true;
    port.send=async body=>{
        const {op}=JSON.parse(body);
        requests.push(op);
        if(refused && op==='freeze')throw refusal;
        return send(body);
    };
    await assert.rejects(driveMove(port),error=>error===refusal);
    assert.equal(requests[requests.length-1],'freeze');
    const staged=await port.journal.load();
    assert.ok(staged && staged.batch>0);
    assert.equal(publishes(),0);
    refused=false;
    assert.equal(await driveMove(port),'Vault moved.');
    assert.equal(publishes(),1);
    assert.equal(await port.journal.load(),undefined);
});
