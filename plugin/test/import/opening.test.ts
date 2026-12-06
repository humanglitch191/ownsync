import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {tmpdir} from 'node:os';
import 'fake-indexeddb/auto';
import * as Y from 'yjs';
import {IDBFactory} from 'fake-indexeddb';
import * as P from '../../../protocol/ownsync';
import {decodeClient,encodeServer,MAX_CHUNK,type AttachmentRow,type ServerFrame} from '../../../server/src/wire';
import {backupEditor,writeLegacyBackup,writeReturningBackup,type LegacyBackupSource} from '../../src/import/backup';
import {legacyBackupReads} from '../../src/import/backupReads';
import {mobileBackup,mobileBackupDirectory} from '../../src/import/mobileBackup';
import {desktopBackup,desktopBackupDirectory} from '../../src/import/desktopBackup';
import {openBackup} from '../../src/import/writer';
import {moveVault} from '../../src/import/moveVault';
import {MoveCuts} from '../../src/import/moveSource';
import {returnDevice} from '../../src/import/returnDevice';
import {recoverySaves} from '../../src/import/recoverySaves';
import {ItemSeal,OpenBudget,type Opened,type Value} from '../../src/engine/client/seal';
import {VaultClient} from '../../src/engine/client/vault';
import {ClientDatabase} from '../../src/engine/client/database';
import type {State} from '../../src/engine/item';
import type {MoveStatus} from '../../src/import/move';
import type {VaultKeys} from '../../src/keys';
import type {Row} from '../../src/import/legacyTypes';

const allowance=16_000_000, raw=new Uint8Array(32).fill(7), vault=new Uint8Array(16), id='12'.repeat(16);
const name='Recording.bin', utf8=new TextEncoder();
async function database(seed:(s:IDBObjectStore)=>void=()=>{}){
    const factory=new IDBFactory(),req=factory.open('ownsync:test',1);
    req.onupgradeneeded=()=>{
        const s=req.result.createObjectStore('kv');
        s.put({cursor:0,synced:true,nextOut:1},'meta');
        s.put({cursor:0},'table/meta');s.put({noteAuthority:true},'table/note-meta');
        s.put(true,'table/migrated');seed(s);
    };
    await new Promise<void>((ok,fail)=>{req.onsuccess=()=>{req.result.close();ok()};req.onerror=()=>fail(req.error)});
    return factory;
}
function source(factory:IDBFactory):LegacyBackupSource {
    return {factory,vaultId:'test',historyId:undefined,phone:true,snapshotJsonLimit:allowance,naming:{first:raw,vault},
        keyFor:()=>raw,files:{list:async()=>[],stat:async()=>undefined,readBinary:async()=>assert.fail('unexpected vault read')},
        editors:()=>[],async *privateFiles(){},async *backedHistory(){},snapshotParts:async()=>assert.fail('unexpected snapshot'),
        attachment:async()=>assert.fail('unexpected Worker body fetch')};
}
async function folders(t:TestContext) {
    const root=await fs.mkdtemp(path.join(tmpdir(),'ownsync-opening-')),v=path.join(root,'vault');
    t.after(()=>fs.rm(root,{recursive:true}));await fs.mkdir(v);
    const abs=(p:string)=>path.join(v,p);
    const adapter={
        exists:async(p:string)=>fs.access(abs(p)).then(()=>true,()=>false),
        mkdir:async(p:string)=>{await fs.mkdir(abs(p),{recursive:true})},
        list:async(p:string)=>{const entries=await fs.readdir(abs(p),{withFileTypes:true});
            const names=(directory:boolean)=>entries.filter(e=>e.isDirectory()===directory).map(e=>path.posix.join(p,e.name));
            return {files:names(false),folders:names(true)}},
        stat:async(p:string)=>{const s=await fs.stat(abs(p));return {type:'file' as const,size:s.size,mtime:s.mtimeMs,ctime:s.ctimeMs}},
        readBinary:async(p:string)=>{const b=await fs.readFile(abs(p));return Uint8Array.from(b).buffer},
        write:(p:string,text:string)=>fs.writeFile(abs(p),text),
        writeBinary:async(p:string,b:ArrayBuffer)=>{assert.ok(b.byteLength<=allowance);await fs.writeFile(abs(p),new Uint8Array(b))},
        rename:(from:string,to:string)=>fs.rename(abs(from),abs(to)),rmdir:(p:string)=>fs.rmdir(abs(p))
    };
    return {root,v,adapter};
}

for(const mode of ['phone','desktop','file changed'] as const)test('backup leaves 21 MiB in place: '+mode,async t=>{
    const {root,v,adapter}=await folders(t),s=source(await database());
    const stat={path:name,size:21*1024**2,mtime:41},shown=new Set<string>();
    let passes=0,reads=0;
    s.files={list:async()=>{passes++;return [{...stat}]},stat:async()=>({...stat,mtime:mode==='file changed'&&passes===2?42:41}),
        readBinary:async()=>{reads++;return assert.fail('read left-in-place file')}};
    s.leftInPlace=p=>shown.add(p);
    const mobile=mode!=='desktop',dest=mobile?mobileBackup(adapter):await desktopBackup(fs,path,v,root);
    const result=await writeReturningBackup(s,dest);
    assert.equal(reads,0);assert.deepEqual([...shown],[name]);
    if(mode==='file changed'){assert.equal(result.state,'not verified');assert.match(result.reason,/changed file Recording.bin/);return}
    assert.equal(result.state,'verified');
    const dir=mobile?mobileBackupDirectory(adapter,result.location):desktopBackupDirectory(fs,path,result.location);
    const reopened=await openBackup(dir),record=reopened.files.find(f=>f.path.startsWith('names/left-in-place/'))!;
    assert.deepEqual(JSON.parse(new TextDecoder().decode(await reopened.read(record.path))),stat);
    assert.ok(!reopened.inventory.files?.has('files/'+name));
    assert.ok(reopened.files.every(f=>f.size<allowance));
});

test('a 30 MB declared Worker attachment allocates no body and requests no piece',async()=>{
    const size=30_000_000,reader=legacyBackupReads({epochs:[[0,raw]],vault,openingBytes:allowance,
        chunk:async()=>assert.fail('fetched piece'),read:async()=>assert.fail('fetched history')});
    const ref={n:size,h:'00'.repeat(32),c:Array(Math.ceil(size/MAX_CHUNK)).fill('aa'.repeat(32))};
    const native=Uint8Array;
    globalThis.Uint8Array=new Proxy(native,{construct(target,args,newTarget){
        assert.notEqual(args[0],size,'allocated declared body');return Reflect.construct(target,args,newTarget);
    }});
    try{assert.equal(await reader.attachment(ref),undefined)}finally{globalThis.Uint8Array=native}
});

async function attachment(size:number){
    const bytes=new Uint8Array(size).fill(29),c:string[]=[];
    const h=P.hex(await P.chunkName(raw,vault,bytes));
    for(let i=0;i<size;i+=MAX_CHUNK)c.push(P.hex(await P.chunkName(raw,vault,bytes.subarray(i,i+MAX_CHUNK))));
    const row:Row={file:id,path:name,bytes:{u:'45'.repeat(16),n:size,c,h},mtime:41,deleted:null,seq:1};
    return {row,bytes,hash:P.hex(await P.sha256(bytes))};
}
const keys={vaultId:vault,epoch:0,keyFor:()=>raw,me:{id:vault},token:async()=>new Uint8Array(32),
    state:{head:{number:0,epoch:0,members:[{id:vault}]}}} as unknown as VaultKeys;
function sealer(budget:OpenBudget){return new ItemSeal(keys,{read:async()=>undefined,write:async()=>assert.fail('unexpected local stage')},budget)}
function response(value:unknown){return {status:200,bytes:utf8.encode(JSON.stringify(value))}}

test('first phone mover refuses a tracked body before creating a backup, fetching or staging',async t=>{
    const {row}=await attachment(18_000_000),s=source(await database(store=>store.put(row,'table/latest/'+id)));
    const db=new ClientDatabase(crypto.randomUUID(),s.factory);t.after(()=>db.close());
    const actions:string[]=[];
    await assert.rejects(moveVault({keys,db,factory:s.factory,host:'https://fixture.invalid',vaultId:'test',source:()=>s,
        codec:sealer(new OpenBudget(allowance)),directory:()=>assert.fail('opened backup'),
        destination:{begin:async()=>assert.fail('wrote backup'),available:async()=>assert.fail('started backup'),
            forMove:async()=>assert.fail('created backup folder')},
        post:async(_,body)=>{actions.push(JSON.parse(new TextDecoder().decode(body.subarray(32))).op);
            return response({phase:'idle',batch:0,generation:0,waiting:[],membership:1,docs:0,files:0})}
    }),{message:'Recording.bin is too large for this phone to move. Move this vault on a computer first, then open it here.'});
    assert.deepEqual(actions,['status']);assert.deepEqual(await db.keys('item/'),[]);
});

test('oversized Worker history retains its reference and asks for no body',async t=>{
    const {row}=await attachment(18_000_000);row.deleted=1;
    const s=source(await database(store=>store.put(row,'table/latest/'+id))),{root,v}=await folders(t);
    const result=await writeLegacyBackup(s,await desktopBackup(fs,path,v,root));
    assert.equal(result.state,'verified');
    const b=await openBackup(desktopBackupDirectory(fs,path,result.location));
    const meta=b.files.find(f=>f.path.startsWith('attachments/')&&f.path.endsWith('.json'))!;
    const data=JSON.parse(new TextDecoder().decode(await b.read(meta.path)));
    assert.equal(data.status,'over opening allowance');assert.equal(data.n,row.bytes.n);
    assert.deepEqual(data.references,[{path:name,deletedAt:1}]);assert.equal(b.files.some(f=>f.path.endsWith('.bin')),false);
});

test('frozen-only 30 MB row stops before delta backup or publication and resumes with a larger allowance',async t=>{
    const {bytes,row}=await attachment(30_000_000),s=source(await database()),{v,root}=await folders(t);
    const db=new ClientDatabase(crypto.randomUUID(),s.factory);t.after(()=>db.close());
    const codec=sealer(new OpenBudget(allowance)),file=P.unhex(id);
    const wire:AttachmentRow={seq:1,deleted:null,file,version:await P.versionTag(raw,vault,row.bytes.u),
        pathkey:await P.tablePathKey(await P.nameKey(raw,vault),name),record:await P.sealEnvelope({vmk:raw,vaultId:vault,
            deviceId:vault,docId:file,epoch:0,kind:P.KIND.attachmentRecord,plaintext:utf8.encode(JSON.stringify({path:name,bytes:row.bytes,mtime:41}))})};
    let fetches=0;
    s.attachment=async()=>{fetches++;return bytes};
    const original=globalThis.WebSocket;
    class Socket {
        constructor(){queueMicrotask(()=>this.onopen())}
        onopen=()=>{};onmessage=(_e:{data:ArrayBuffer})=>{};close(){}
        send(raw:Uint8Array){
            const frame=decodeClient(raw),send=(frame:ServerFrame)=>this.onmessage({data:Uint8Array.from(encodeServer(frame)).buffer});
            if(frame.t==='table')send({t:'format',table:true});
            else if(frame.t==='since'){send({t:'row',row:wire});send({t:'tableSynced',seq:1})}
            else assert.equal(frame.t,'hello');
        }
    }
    globalThis.WebSocket=Socket as unknown as typeof WebSocket;t.after(()=>{globalThis.WebSocket=original});
    let state:MoveStatus={batch:0,tip:'',mine:false,phase:'idle',engine:false,generation:0,waiting:[],hasBackedHistory:false,docs:0,files:0,membership:1};
    const dest=await desktopBackup(fs,path,v,root),writes:string[]=[];
    const frozenWrites:string[]=[];
    const host={keys,db,codec,factory:s.factory,vaultId:'test',host:'https://fixture.invalid',source:()=>s,
        directory:(p:string)=>desktopBackupDirectory(fs,path,p),destination:{...dest,forMove:async(key:string,delta:boolean)=>{
            if(delta)frozenWrites.push('delta backup');return dest.forMove!(key,delta)}},
        post:async(_:string,body:Uint8Array)=>{
            const text=new TextDecoder().decode(body.subarray(32)),cmd=JSON.parse(text);
            if(cmd.op!=='status')writes.push(cmd.op);
            if(cmd.op==='claim')state={...state,phase:'stage',mine:true,generation:1};
            if(cmd.op==='freeze')state={...state,phase:'frozen',cut:{docs:0,files:1,membership:1}};
            if(cmd.op==='stage'){frozenWrites.push('stage');state={...state,batch:cmd.batch+1,tip:P.hex(await P.sha256(utf8.encode(text)))}}
            if(cmd.op==='publish')state={...state,phase:'waiting',engine:true};
            return response(state);
        }};
    await assert.rejects(moveVault(host),{message:'Recording.bin is too large for this phone to move. Move this vault on a computer first, then open it here.'});
    assert.equal(fetches,0);assert.deepEqual(frozenWrites,[]);assert.deepEqual(writes,['claim','freeze']);
    assert.deepEqual(await db.keys('item/'),[]);
    s.snapshotJsonLimit=64_000_000;codec.allowance.resize(s.snapshotJsonLimit);
    assert.equal(await moveVault(host),'Vault moved.');assert.ok(fetches>0);assert.equal(writes[writes.length-1],'publish');
});

async function returningMember(){
    const kp=await P.generateKeyPair(),me={id:vault,pub:kp.pub,priv:await P.importPrivate(kp.d,kp.pub)};
    const k={...keys,me} as VaultKeys,secret=P.randomBytes(32);
    const grant=await P.wrapVmk({vaultId:vault,epoch:0,sender:me,recipient:me,vmk:secret,
        recordHash:await P.sha256(utf8.encode(JSON.stringify(['ownsync/move/grant',1])))});
    return {k,me,secret,grant};
}

for(const changed of [false,true])test('returning phone leaves the 18 MB file untouched, offline edit='+changed,async t=>{
    const {row,bytes,hash}=await attachment(18_000_000),stat={path:name,size:bytes.length,mtime:changed?42:41};
    const factory=await database(store=>{
        store.put(row,'table/latest/'+id);store.put({path:name,base:{path:name,bytes:row.bytes}},'table/local/'+id);
        store.put({path:name,size:bytes.length,mtime:41,hash:row.bytes.h},'table/observed/'+name);
    });
    const s=source(factory);s.files.list=async()=>[stat];s.files.stat=async()=>stat;
    const {adapter}=await folders(t),destination=mobileBackup(adapter);
    const {k,me,secret,grant}=await returningMember();
    const codec=new MoveCuts(k,1,0),cut=await codec.seal(id,{kind:'attachment',inc:'ab'.repeat(16),op:'cd'.repeat(16),hash,row});
    const db=new ClientDatabase(crypto.randomUUID(),factory);t.after(()=>db.close());
    const budget=new OpenBudget(allowance);
    let client:VaultClient;
    client=new VaultClient('',k,db,{status(){},problem(_,e){assert.fail(String(e))},async attach(head){
        budget.check(stat.size*2);
        const disk=changed?await client.codec.stageAttachment(bytes):head.content!;
        return {disk,adapter:{sample:()=>({value:disk,generation:0,diskGeneration:0}),prepare(){},
            alternatePath:()=>assert.fail('renamed file'),install:()=>assert.fail('wrote or deleted original file')},
            merge:()=>assert.fail('unexpected merge')};
    }},'returning',budget);
    if(changed)bytes[0]=81;
    let done=false;
    assert.ok(await returnDevice({source:s,destination,keys:k,epoch:0,roster:[me],
        status:async()=>({phase:'waiting',engine:true,generation:1,batch:0,tip:'',mine:false,docs:0,files:1,membership:1,hasBackedHistory:false,
            waiting:[{id:P.hex(me.id),grant:Buffer.from(P.concat(me.id,grant)).toString('base64'),done:false}]}),
        list:async(_,after)=>after?[]:[id],read:async()=>Uint8Array.from(Buffer.from(cut.cut,'base64')),
        submit:recoverySaves(db,client.codec,0,k,1),done:async(_,item,proof)=>{assert.equal(item,P.hex(me.id));assert.equal(proof,P.hex(secret));done=true}}));
    assert.ok(done);
    const [seed]=await db.entries<State<Opened,Value>>('item/');
    assert.ok(seed);assert.equal(seed.intent,undefined);assert.equal(seed.placement,undefined);
    assert.deepEqual(seed.disk,changed?undefined:seed.base.content);
    await client.openKnown();assert.equal(await client.waitingReason(id,seed),'too large for this device');
    await client.changeBudget(64_000_000);
    const local=await client.item(id),saved=await local.state();
    const content=saved.mine??saved.base.content;
    assert.ok(content && typeof content!=='string');assert.equal(content.hash,P.hex(await P.sha256(bytes)));
    if(changed)assert.deepEqual(await client.codec.attachment(content),bytes);
    assert.equal(saved.intent,undefined);assert.equal(saved.placement,undefined);
    assert.notEqual(await client.waitingReason(id,saved),'too large for this device');
});

test('refuse an oversized private stage before IndexedDB clones its body',async t=>{
    const {row}=await attachment(18_000_000),key='table/blob/'+row.bytes.u;
    const factory=await database(store=>{
        store.put(row,'table/latest/'+id);store.put(true,'table/stage/'+row.bytes.u);store.put(new Uint8Array(row.bytes.n),key);
    });
    const original=IDBObjectStore.prototype.get;let gets=0;
    t.mock.method(IDBObjectStore.prototype,'get',function(this:IDBObjectStore,k:IDBValidKey){
        if(k===key)gets++;return original.call(this,k);
    });
    const {adapter}=await folders(t),result=await writeReturningBackup(source(factory),mobileBackup(adapter));
    assert.equal(result.state,'not verified');assert.match(result.reason,/Cannot verify staged attachment Recording.bin/);assert.equal(gets,0);
});

test('independently reopen a verified pre-change inventory with ordinary files',async()=>{
    const bytes=utf8.encode('original bytes'),p='files/Original.md';
    const manifest=utf8.encode(JSON.stringify({format:'ownsync-0.2.6',scope:'full',files:[{path:p,size:bytes.length,hash:P.hex(await P.sha256(bytes))}]}));
    const opened=await openBackup({list:async()=>['inventory.json',p],read:async name=>name===p?bytes:manifest});
    assert.deepEqual(await opened.read(p),bytes);assert.equal(opened.scope,'full');
});

test('an oversized Markdown editor is left on disk only when it matches the completed save',async t=>{
    const {adapter}=await folders(t),s=source(await database()),path='Open.md';
    const lines=['café','猫🙂'],saved=lines.join('\n'),size=utf8.encode(saved).length;
    const stat={path,size,mtime:42},shown=new Set<string>();
    s.leftInPlace=p=>shown.add(p);s.snapshotJsonLimit=size-1;
    s.files.list=async()=>[stat];s.files.stat=async()=>stat;
    const editor={lineCount:()=>lines.length,getLine:(i:number)=>lines[i]!,getValue:()=>assert.fail('copied whole editor')};
    s.editors=()=>backupEditor('view-1',path,editor,stat.size,s.snapshotJsonLimit!,saved);
    const result=await writeReturningBackup(s,mobileBackup(adapter));
    assert.equal(result.state,'verified');assert.deepEqual([...shown],[path]);
    const backup=await openBackup(mobileBackupDirectory(adapter,result.location));
    const record=backup.files.find(f=>f.path.startsWith('names/left-in-place/'))!;
    assert.deepEqual(JSON.parse(new TextDecoder().decode(await backup.read(record.path))),stat);
    assert.ok(backup.files.every(f=>!f.path.startsWith('editors/') && f.path!=='files/'+path));
    lines[1]='猫🙃';
    for(const diskSize of [size,1]){
        stat.size=diskSize;
        const refused=await writeReturningBackup(s,mobileBackup(adapter));
        assert.equal(refused.state,'not verified');assert.match(refused.reason,/Open.md is open with unsaved changes.*computer first/);
    }
    lines[1]='猫🙂';assert.throws(()=>backupEditor('view-1',path,editor,size,size-1),/Open.md is open with unsaved changes/);
    assert.deepEqual(backupEditor('view-1',path,editor,size+1,size-1,lines.join('\r\n')),[]);
    assert.deepEqual(backupEditor('view-1',path,{...editor,getValue:()=>saved},size,size,saved),[{view:'view-1',path,text:saved}]);
});

test('a returning phone keeps an oversized tracked note with a private outbox edit unacknowledged',async t=>{
    const path='Queued.md',doc=new Y.Doc();
    doc.getText('t').insert(0,'private edit');
    const data=Y.encodeStateAsUpdate(doc);doc.destroy();
    const factory=await database(store=>{
        store.put({id,file:id,diskPath:path,editor:'closed'},'table/note-state/'+id);
        store.put({doc:id,kind:'update',data},'out:1');
    });
    const s=source(factory),stat={path,size:allowance+1,mtime:42};
    s.files.list=async()=>[stat];s.files.stat=async()=>stat;
    const {adapter}=await folders(t),{k,me,grant}=await returningMember();
    await assert.rejects(returnDevice({source:s,destination:mobileBackup(adapter),keys:k,epoch:0,roster:[me],
        status:async()=>({phase:'waiting',engine:true,generation:1,batch:0,tip:'',mine:false,docs:1,files:0,membership:1,hasBackedHistory:false,
            waiting:[{id:P.hex(me.id),grant:Buffer.from(P.concat(me.id,grant)).toString('base64'),done:false}]}),
        list:async()=>[],read:async()=>assert.fail('unexpected cut read'),
        submit:async()=>assert.fail('submitted oversized note'),done:async()=>assert.fail('acknowledged private edit')}),
        /Queued.md has changes waiting to sync.*Move this vault on a computer first/);
});
