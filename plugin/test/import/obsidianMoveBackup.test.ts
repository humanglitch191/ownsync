import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import * as fs from 'node:fs/promises';
import {readFileSync} from 'node:fs';
import * as path from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {createJiti} from 'jiti';
import 'fake-indexeddb/auto';
import type {App,Stat} from 'obsidian';
import type {VaultKeys} from '../../src/keys';
import type {ItemSeal} from '../../src/engine/client/seal';
import {mobileBackupDirectory} from '../../src/import/mobileBackup';
import {noteHash} from '../../src/import/noteHash';
import {openBackup} from '../../src/import/writer';

const stub=fileURLToPath(new URL('../devices-obsidian.cjs',import.meta.url));
const jiti=createJiti(import.meta.url,{alias:{obsidian:stub},tryNative:false});
const obsidian=jiti(stub);
obsidian.Platform.isDesktopApp=false;
obsidian.requestUrl=()=>assert.fail('Local backup reached the Worker');
const {backupLocalWork}=jiti('../../src/import/obsidianMove.ts') as typeof import('../../src/import/obsidianMove');

const decode=(bytes:Uint8Array)=>new TextDecoder().decode(bytes);
const scratch='.obsidian/plugins/ownsync';
const fixture=JSON.parse(readFileSync(new URL('./f7ee410.json',import.meta.url),'utf8'),(_key,value)=>
    value && typeof value==='object' && '$bytes' in value?Uint8Array.from(Buffer.from(value.$bytes,'base64')):value);

function result<T>(request:IDBRequest<T>) {
    return new Promise<T>((resolve,reject)=>{
        request.onsuccess=()=>resolve(request.result);
        request.onerror=()=>reject(request.error);
    });
}

async function setup(t:TestContext, vaultId:string, incomplete=false){
    const root=await fs.mkdtemp(path.join(tmpdir(),'ownsync-local-backup-'));
    const historyId='local-backup-'+vaultId;
    t.after(async()=>{
        await fs.rm(root,{recursive:true});
        await result(indexedDB.deleteDatabase('ownsync:'+vaultId));
        await result(indexedDB.deleteDatabase('ownsync-history-'+historyId));
    });
    const device=indexedDB.open('ownsync:'+vaultId,1);
    device.onupgradeneeded=()=>{
        const store=device.result.createObjectStore('kv');
        for(const [key,value] of [...fixture.typed,...fixture.attachment])store.add(value,key);
    };
    (await result(device)).close();
    const history=indexedDB.open('ownsync-history-'+historyId,1);
    history.onupgradeneeded=()=>{
        const meta=history.result.createObjectStore('meta',{keyPath:'id'});
        const text=history.result.createObjectStore('text');
        for(const [entry,body] of fixture.history){
            meta.add(entry);
            if(!incomplete)text.add(body,entry.id);
        }
    };
    (await result(history)).close();

    const scratchFile=scratch+'/attachments/'+vaultId+'/notes/displaced';
    await fs.mkdir(path.dirname(path.join(root,scratchFile)),{recursive:true});
    await fs.writeFile(path.join(root,scratchFile),'private scratch copy');
    await fs.writeFile(path.join(root,'Plan.md'),'Plan');
    await fs.writeFile(path.join(root,'Big.bin'),new Uint8Array(4097));
    const adapter={
        exists:async(p:string)=>fs.access(path.join(root,p)).then(()=>true,()=>false),
        mkdir:(p:string)=>fs.mkdir(path.join(root,p)),
        async list(p:string){
            const entries=await fs.readdir(path.join(root,p),{withFileTypes:true});
            const child=(name:string)=>p==='/'?name:p+'/'+name;
            return {files:entries.filter(e=>e.isFile()).map(e=>child(e.name)),
                folders:entries.filter(e=>e.isDirectory()).map(e=>child(e.name))};
        },
        async stat(p:string):Promise<Stat|null>{
            try{
                const s=await fs.stat(path.join(root,p));
                return {type:s.isFile()?'file':'folder',size:s.size,mtime:s.mtimeMs,ctime:s.ctimeMs};
            }catch(error){
                if((error as NodeJS.ErrnoException).code==='ENOENT')return null;
                throw error;
            }
        },
        readBinary:async(p:string)=>Uint8Array.from(await fs.readFile(path.join(root,p))).buffer,
        write:(p:string,text:string)=>fs.writeFile(path.join(root,p),text),
        writeBinary:(p:string,bytes:ArrayBuffer)=>fs.writeFile(path.join(root,p),new Uint8Array(bytes)),
        rename:(from:string,to:string)=>fs.rename(path.join(root,from),path.join(root,to)),
        rmdir:(p:string,recursive?:boolean)=>(recursive?fs.rm(path.join(root,p),{recursive:true}):fs.rmdir(path.join(root,p))),
    };
    const files=new Map(await Promise.all(['Plan.md','Big.bin'].map(async p=>[p,{path:p,stat:await adapter.stat(p)}] as const)));
    const view=new obsidian.MarkdownView(files.get('Plan.md'),{lineCount:()=>1,getLine:()=>'unsaved',getValue:()=>'unsaved'});
    const app={
        vault:{adapter,configDir:'.obsidian',getFileByPath:(p:string)=>files.get(p)??null,getFolderByPath:()=>null},
        workspace:{getLeavesOfType:()=>[{id:'leaf',view}]},
        loadLocalStorage:(key:string)=>{assert.equal(key,'ownsync-history-id');return historyId},
    } as unknown as App;
    const keys={vaultId:new Uint8Array(16),keyFor:(epoch:number)=>{assert.equal(epoch,0);return new Uint8Array(32).fill(7)}} as VaultKeys;
    const codec={allowance:{bytes:4096}} as ItemSeal;
    const notices:string[]=[];
    const reads:string[]=[];
    const run=(signal=new AbortController().signal,onRead?:(p:string)=>void,budget?:number)=>backupLocalWork(app,scratch,vaultId,keys,codec,async p=>{
        reads.push(p);
        onRead?.(p);
        return new Uint8Array(await adapter.readBinary(p));
    },message=>notices.push(message),signal,budget);
    return {root,adapter,run,notices,reads,scratchFile};
}

test('local backup verifies private work without reaching the Worker or opening a move journal',async t=>{
    const {adapter,run,notices,reads,scratchFile}=await setup(t,'backup-success');
    const databases=await indexedDB.databases();
    const location=await run();
    assert.match(location,/^\.ownsync-backup-.*\/verified$/);
    const backup=await openBackup(mobileBackupDirectory(adapter,location));
    assert.equal(backup.scope,'returning device');
    assert.equal(decode(await backup.read('files/Plan.md')),'Plan');
    assert.equal(decode(await backup.read('editors/'+await noteHash('leaf')+'.md')),'unsaved');
    assert.equal(decode(await backup.read('copies/scratch/notes/displaced')),'private scratch copy');
    const [[entry,body]]=fixture.history;
    assert.equal(decode(await backup.read('history/local/'+await noteHash(entry.id)+'.md')),body);
    const [queueKey]=fixture.typed.find(([key]:[string])=>key.startsWith('out:'));
    assert.equal(JSON.parse(decode(await backup.read('queues/'+await noteHash(queueKey)+'.json'))).key,queueKey);
    assert.ok(backup.files.some(file=>file.path.startsWith('attachments/staged/')));
    assert.ok(notices.some(message=>message.includes(location)));
    assert.ok(notices.some(message=>message.includes('uncopied:') && message.includes('Big.bin')));
    assert.ok(!reads.includes('Big.bin'));
    assert.equal((await adapter.stat('Big.bin'))?.size,4097);
    assert.equal(decode(new Uint8Array(await adapter.readBinary(scratchFile))),'private scratch copy');
    assert.deepEqual(await indexedDB.databases(),databases);
});

test('desktop requires a storage confirmation and writes through the same vault adapter',async t=>{
    obsidian.Platform.isDesktopApp=true;
    t.after(()=>{obsidian.Platform.isDesktopApp=false});
    const {adapter,run,notices}=await setup(t,'backup-desktop');
    await assert.rejects(run(),error=>error instanceof Error && /drive that holds this vault/.test(error.message) && !error.message.includes('Android'));
    assert.deepEqual((await adapter.list('/')).folders,['.obsidian']);
    const location=await run(undefined,undefined,1_000_000);
    const backup=await openBackup(mobileBackupDirectory(adapter,location));
    assert.equal(decode(await backup.read('files/Plan.md')),'Plan');
    assert.ok(notices.some(message=>message.includes(location+' inside this vault')));
});

test('incomplete local History fails safely without a verified destination',async t=>{
    const {adapter,run,notices,scratchFile}=await setup(t,'backup-incomplete',true);
    const databases=await indexedDB.databases();
    await assert.rejects(run(),/Incomplete legacy History/);
    for(const folder of (await adapter.list('/')).folders.filter(p=>p.startsWith('.ownsync-backup-'))){
        assert.ok(!await adapter.exists(folder+'/verified'));
    }
    assert.ok(!notices.some(message=>message.includes('Your verified backup')));
    assert.equal(decode(new Uint8Array(await adapter.readBinary('Plan.md'))),'Plan');
    assert.equal(decode(new Uint8Array(await adapter.readBinary(scratchFile))),'private scratch copy');
    assert.deepEqual(await indexedDB.databases(),databases);
});

test('cancelling during the source verification pass prevents publication',async t=>{
    const {adapter,run,notices}=await setup(t,'backup-cancelled');
    const controller=new AbortController();
    let scratchReads=0;
    await assert.rejects(run(controller.signal,p=>{
        if(p.endsWith('/notes/displaced') && ++scratchReads===2)controller.abort();
    }),{name:'AbortError'});
    assert.equal(scratchReads,2);
    const containers=(await adapter.list('/')).folders.filter(p=>p.startsWith('.ownsync-backup-'));
    for(const container of containers)assert.deepEqual(await adapter.list(container),{files:[],folders:[]});
    assert.ok(!notices.some(message=>message.includes('Your verified backup')));
});
