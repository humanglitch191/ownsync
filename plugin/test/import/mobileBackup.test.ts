import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {tmpdir} from 'node:os';
import type {Stat} from 'obsidian';
import {mobileBackup,mobileBackupDirectory,moveBackupDirectory,newUnsentExportFolder} from '../../src/import/mobileBackup';
import {openBackup,writeBackup,writePrivateExport,type BackupFile} from '../../src/import/writer';
import {vaultPathIncluded} from '../../src/adapter/inventory';

const file='files/Notes/Plan.md';
// Android's rmdir is recursive, so an empty container is left in place. Nothing else may remain.
async function assertOnlyEmptyContainers(adapter:{list(p:string):Promise<{files:string[];folders:string[]}>}){
    const root=await adapter.list('/');
    assert.deepEqual(root.files,[]);
    for(const folder of root.folders)assert.deepEqual(await adapter.list(folder),{files:[],folders:[]});
}
const content=new TextEncoder().encode('unsent edit');

async function setup(t:TestContext){
    const root=await fs.mkdtemp(path.join(tmpdir(),'ownsync-mobile-backup-'));
    t.after(()=>fs.rm(root,{recursive:true}));
    const absolute=(p:string)=>path.join(root,p);
    const adapter={
        exists:async(p:string)=>fs.access(absolute(p)).then(()=>true,()=>false),
        mkdir:(p:string)=>fs.mkdir(absolute(p)),
        async list(p:string){
            const entries=await fs.readdir(absolute(p),{withFileTypes:true});
            const names=(folder:boolean)=>entries.filter(e=>e.isDirectory()===folder)
                .map(e=>p==='/'?e.name:p+'/'+e.name);
            return {files:names(false),folders:names(true)};
        },
        async stat(p:string):Promise<Stat|null>{
            try{
                const s=await fs.stat(absolute(p));
                return {type:s.isDirectory()?'folder':'file',size:s.size,mtime:s.mtimeMs,ctime:s.ctimeMs};
            }catch(error){
                if((error as NodeJS.ErrnoException).code==='ENOENT')return null;
                throw error;
            }
        },
        readBinary:async(p:string)=>Uint8Array.from(await fs.readFile(absolute(p))).buffer,
        write:(p:string,text:string)=>fs.writeFile(absolute(p),text),
        writeBinary:(p:string,bytes:ArrayBuffer)=>fs.writeFile(absolute(p),new Uint8Array(bytes)),
        rename:(from:string,to:string)=>fs.rename(absolute(from),absolute(to)),
        rmdir:(p:string,recursive?:boolean)=>(recursive?fs.rm(absolute(p),{recursive:true}):fs.rmdir(absolute(p))),
    };
    const capture=(bytes:Uint8Array)=>async function*():AsyncIterable<BackupFile>{
        yield {source:'files',path:'Notes/Plan.md',bytes};
    };
    const run=(scope:'full'|'returning device'='returning device',bytes=content)=>writeBackup(capture(bytes),mobileBackup(adapter),scope);
    return {adapter,run,capture,root};
}

for(const old of [
    'C:\\Backups\\Ownsync backup 2026-12-20T02-03-04-005Z-'+'a'.repeat(64)+'\\verified',
    '/Backups\\..\\Archive\t/Ownsync backup 2026-12-20T02-03-04-005Z-'+'a'.repeat(64)+'/verified',
]) test('old '+(old.startsWith('/')?'POSIX':'Windows')+' desktop journal opens only a manually copied and verified vault folder',async t=>{
    const {adapter,run,root}=await setup(t);
    const journal=()=>moveBackupDirectory(adapter,old,true);
    const stat=t.mock.method(adapter,'stat');
    let target='';
    await assert.rejects(openBackup(journal()),(error:Error)=>{
        assert.ok(error.message.includes(old));
        assert.match(error.message,/Copy the entire verified folder.*retry Move/);
        target=error.message.match(/(\.ownsync-backup-legacy-[a-f0-9]{64}\/verified)\/inventory\.json/)?.[1]??'';
        assert.ok(target);
        return true;
    });
    assert.equal(vaultPathIncluded('.obsidian',target+'/inventory.json'),false);
    assert.deepEqual(stat.mock.calls.map(call=>call.arguments),[[target]]);
    if(!old.startsWith('/'))assert.throws(()=>moveBackupDirectory(adapter,old.replace('Backups','..'),true),/invalid backup location/);
    assert.throws(()=>moveBackupDirectory(adapter,old.replace('a'.repeat(64),'a'.repeat(64)+'\n'),true),/invalid backup location/);
    assert.throws(()=>moveBackupDirectory(adapter,old.slice(old.indexOf('Ownsync backup')),true),/invalid backup location/);
    assert.throws(()=>moveBackupDirectory(adapter,old.replace('Backups','Back\0ups'),true),/invalid backup location/);
    assert.throws(()=>moveBackupDirectory(adapter,'/other/folder/verified',true),/invalid backup location/);
    assert.throws(()=>moveBackupDirectory(adapter,old,false),/Invalid vault backup folder/);
    const result=await run('full');
    assert.equal(result.state,'verified');
    if(result.state!=='verified')return;
    await fs.mkdir(path.dirname(path.join(root,target)));
    await fs.cp(path.join(root,result.location),path.join(root,target),{recursive:true});
    assert.deepEqual(await (await openBackup(journal())).read(file),content);
    await adapter.write(target+'/'+file,'changed');
    await assert.rejects(openBackup(journal()),/Damaged backup file/);
});

test('unsent export publishes unique hidden folders only after every note verifies',async t=>{
    const {adapter}=await setup(t);
    const exportTo=(folder:string)=>mobileBackup(adapter,undefined,undefined,folder);
    const first=newUnsentExportFolder(),second=newUnsentExportFolder();
    assert.notEqual(first,second);
    assert.equal(vaultPathIncluded('.obsidian',first+'/verified/copies/Note.md'),false);
    const check=()=>{};
    const location=await writePrivateExport(exportTo(first),check,async write=>{
        await write('v1/Note.md',content);
        await write('v2/Note.md',new Uint8Array());
    });
    assert.equal(location,first+'/verified');
    const backup=await openBackup(mobileBackupDirectory(adapter,location));
    assert.deepEqual(await backup.read('copies/v1/Note.md'),content);
    assert.deepEqual(await backup.read('copies/v2/Note.md'),new Uint8Array());
    await assert.rejects(writePrivateExport(exportTo(second),check,async write=>{
        await write('Note.md',content);
        await adapter.write(second+'/unverified/copies/Note.md','wrong bytes');
    }),/Damaged backup file/);
    assert.deepEqual(await adapter.list(second),{files:[],folders:[]});
    const cancelled=newUnsentExportFolder(),abort=new AbortController();
    await assert.rejects(writePrivateExport(exportTo(cancelled),()=>abort.signal.throwIfAborted(),async write=>{
        await write('Note.md',content);
        abort.abort();
    }),{name:'AbortError'});
    assert.deepEqual(await adapter.list(cancelled),{files:[],folders:[]});
});

test('mobile backup reports a permission error with the relative path and preserves its cause',async t=>{
    const {adapter,run}=await setup(t);
    const failure=Error('EACCES: permission denied');
    adapter.writeBinary=async()=>{throw failure};
    const reason='Could not write files/Notes/Plan.md to the backup on this device: EACCES: permission denied';
    const result=await run();
    assert.equal(result.state,'not verified');
    assert.equal(result.reason,reason);
    assert.equal(result.needsAnotherDevice,false);
    const output=await (await mobileBackup(adapter).forMove!('a'.repeat(64),false)).begin();
    await assert.rejects(output.write(file,content),{message:reason,cause:failure});
});

for(const name of ['Quota report.md','Disk full notes.md','ENOSPC.md','disk quota exceeded.md']){
    test('mobile backup ignores storage terms in the path: '+name,async t=>{
        const {adapter}=await setup(t);
        const relative='files/'+name;
        let message='';
        adapter.writeBinary=async p=>{
            const reportedPath=name==='disk quota exceeded.md'?relative:'/storage/emulated/0/Vault/'+p;
            message=reportedPath+': EACCES (Permission denied)';
            throw Error(message);
        };
        const result=await writeBackup(async function*(){
            yield {source:'files',path:name,bytes:content};
        },mobileBackup(adapter),'returning device');
        assert.equal(result.state,'not verified');
        assert.equal(result.needsAnotherDevice,false);
        assert.equal(result.reason,'Could not write '+relative+' to the backup on this device: '+message);
    });
}

for(const scope of ['full','returning device'] as const){
    test('mobile no-room advice matches the '+scope+' scope',async t=>{
        const {adapter,run}=await setup(t);
        adapter.writeBinary=async()=>{throw Error('write failed: ENOSPC (No space left on device)')};
        const result=await run(scope);
        assert.equal(result.state,'not verified');
        assert.ok(result.required && result.required>content.length);
        const size=result.required+' bytes';
        assert.equal(result.needsAnotherDevice,scope==='full');
        assert.equal(result.reason,scope==='full'?
            'Backup needs '+size+'. Start the move from another device.':
            'This device ran out of space for the backup. Free up about '+size+
            ' on this device and try again. Your unsent edits are only on this device, so keep it.');
    });
}

test('mobile backup also recognizes storage error codes and quota errors',async t=>{
    const {adapter}=await setup(t);
    const output=await mobileBackup(adapter).begin();
    const errors=[{code:'ENOSPC'},{code:'EDQUOT'},{name:'QuotaExceededError'},
        {message:'Not enough space'},{message:'No space left on device'},{message:'write failed: EDQUOT'},
        {message:'Disk quota exceeded'},{message:'write failed: QuotaExceededError'}];
    for(const error of errors){
        adapter.writeBinary=async()=>{throw error};
        await assert.rejects(output.write(file,content),{code:'ENOSPC'});
    }
});

test('a previous full mobile backup keeps returning-device space advice on retry',async t=>{
    const {adapter,capture}=await setup(t);
    const destination=mobileBackup(adapter);
    const move=()=>destination.forMove!('b'.repeat(64),false);
    const first=await writeBackup(capture(content),await move(),'full');
    assert.equal(first.state,'verified',JSON.stringify(first));
    adapter.writeBinary=async()=>{throw Error('write failed: ENOSPC')};
    const retry=await writeBackup(capture(new Uint8Array([1])),await move(),'returning device');
    assert.equal(retry.state,'not verified');
    assert.equal(retry.needsAnotherDevice,false);
    assert.match(retry.reason,/^This device ran out of space for the backup\./);
    assert.doesNotMatch(retry.reason,/another device/);
    assert.equal(retry.partial,undefined);
    const backup=await openBackup(mobileBackupDirectory(adapter,first.location));
    assert.deepEqual(await backup.read(file),content);
    assert.equal(await adapter.exists(path.posix.dirname(first.location)+'/unverified'),false);
});

test('mobile backup tolerates a failed mkdir when the directory exists',async t=>{
    const {adapter,run}=await setup(t);
    const mkdir=adapter.mkdir;
    adapter.mkdir=async p=>{
        await mkdir(p);
        if(p.endsWith('/files/Notes'))throw Error('Directory already exists');
    };
    const result=await run();
    assert.equal(result.state,'verified',JSON.stringify(result));
});

test('mobile backup surfaces a mkdir failure when the directory is missing',async t=>{
    const {adapter,run}=await setup(t);
    const mkdir=adapter.mkdir;
    adapter.mkdir=async p=>{
        if(p.endsWith('/files/Notes'))throw Error('Cannot create directory');
        await mkdir(p);
    };
    const result=await run();
    assert.equal(result.state,'not verified');
    assert.equal(result.reason,'Could not write files/Notes/Plan.md to the backup on this device: Cannot create directory');
    assert.equal(result.needsAnotherDevice,false);
});

test('mobile backup verifies correct bytes even when stat reports the wrong size',async t=>{
    const {adapter,run}=await setup(t);
    const stat=adapter.stat;
    adapter.stat=async p=>{
        const actual=await stat(p);
        return actual && p.endsWith('/'+file)?{...actual,size:0}:actual;
    };
    const result=await run();
    assert.equal(result.state,'verified',JSON.stringify(result));
});

test('mobile backup retries binary writes that silently produce an empty file',async t=>{
    const {adapter}=await setup(t);
    const writeBinary=adapter.writeBinary,write=adapter.write;
    const writes=new Map<string,number>();
    const record=(p:string)=>{
        const count=(writes.get(p)??0)+1;
        writes.set(p,count);
        return count;
    };
    adapter.writeBinary=(p,bytes)=>writeBinary(p,record(p)===1?new ArrayBuffer(0):bytes);
    adapter.write=(p,text)=>write(p,record(p)===1?'':text);
    const result=await writeBackup(async function*(){
        yield {source:'files',path:'Notes/Plan.md',bytes:content};
        yield {source:'files',path:'Empty.md',bytes:new Uint8Array()};
    },mobileBackup(adapter),'returning device');
    assert.equal(result.state,'verified',JSON.stringify(result));
    const count=(name:string)=>[...writes].find(([p])=>p.endsWith('/'+name))?.[1];
    assert.equal(count(file),2);
    assert.equal(count('inventory.json'),2);
    assert.equal(count('files/Empty.md'),1);
    const backup=await openBackup(mobileBackupDirectory(adapter,result.location));
    assert.deepEqual(await backup.read(file),content);
    assert.equal((await backup.read('files/Empty.md')).length,0);
});

test('mobile backup retries a text write that leaves unintended bytes in an empty file',async t=>{
    const {adapter,run}=await setup(t);
    const write=adapter.write;
    let attempts=0;
    adapter.write=(p,text)=>write(p,++attempts===1?'unexpected':text);
    const result=await run('returning device',new Uint8Array());
    assert.equal(result.state,'verified',JSON.stringify(result));
    assert.equal(attempts,2);
});

test('mobile backup reports possible storage pressure when a file stays empty after three writes',async t=>{
    const {adapter,run}=await setup(t);
    const writeBinary=adapter.writeBinary;
    let attempts=0;
    adapter.writeBinary=(p)=>{attempts++;return writeBinary(p,new ArrayBuffer(0))};
    const result=await run();
    assert.equal(attempts,3);
    assert.equal(result.state,'not verified');
    assert.equal(result.reason,'Could not write files/Notes/Plan.md to the backup on this device: the saved file has 0 of 11 bytes after 3 attempts.'+
        ' This can mean the device is low on storage: the backup needs about 189 bytes.'+
        ' Free up space and try again. If it still fails, report this message.');
    assert.equal(result.needsAnotherDevice,false);
    assert.doesNotMatch(result.reason,/ran out of space/);
});

test('the final mobile backup check rejects a file truncated after its write check',async t=>{
    const {adapter,run}=await setup(t);
    const writeBinary=adapter.writeBinary;
    adapter.writeBinary=async(p,bytes)=>{
        if(p.endsWith('/inventory.json'))await adapter.write(p.slice(0,-'inventory.json'.length)+file,'');
        await writeBinary(p,bytes);
    };
    const result=await run();
    assert.equal(result.state,'not verified');
    assert.equal(result.reason,'Damaged backup file '+file);
    assert.equal(result.needsAnotherDevice,false);
    await assertOnlyEmptyContainers(adapter);
});

test('mobile backup reports same-length corrupt reread bytes as a verification failure',async t=>{
    const {adapter,run}=await setup(t);
    const stat=adapter.stat;
    adapter.stat=async p=>{
        const actual=await stat(p);
        return actual && p.endsWith('/'+file)?{...actual,size:0}:actual;
    };
    const writeBinary=adapter.writeBinary;
    adapter.writeBinary=(p,bytes)=>writeBinary(p,p.endsWith('/'+file)?new ArrayBuffer(bytes.byteLength):bytes);
    const result=await run();
    assert.equal(result.state,'not verified');
    assert.equal(result.reason,'Could not verify '+file+' in the backup on this device: saved contents differ');
    assert.doesNotMatch(result.reason,/low on storage/);
    assert.equal(result.needsAnotherDevice,false);
});

test('mobile backup writes an empty file as text and verifies it',async t=>{
    const {adapter,run}=await setup(t);
    const write=adapter.write,writeBinary=adapter.writeBinary;
    const writes:string[]=[];
    adapter.write=async(p,text)=>{
        assert.equal(text,'');
        writes.push(p);
        await write(p,text);
    };
    adapter.writeBinary=async(p,bytes)=>{
        assert.ok(bytes.byteLength>0);
        await writeBinary(p,bytes);
    };
    const result=await run('returning device',new Uint8Array());
    assert.equal(result.state,'verified',JSON.stringify(result));
    assert.deepEqual(writes,[result.location.replace(/\/verified$/,'/unverified')+'/'+file]);
    const backup=await openBackup(mobileBackupDirectory(adapter,result.location));
    assert.equal((await backup.read(file)).length,0);
});

for(const scope of ['returning device','full'] as const){
    test('mobile FILE_NOTCREATED reports possible storage pressure for '+scope,async t=>{
        const {adapter}=await setup(t);
        let writes=0;
        adapter.writeBinary=async()=>{writes++;throw Error('FILE_NOTCREATED')};
        const result=await writeBackup(async function*(){
            yield {source:'files',path:'Attachments/Photo.png',bytes:content};
            yield {source:'files',path:'Later.bin',bytes:new Uint8Array(3_000_000)};
        },mobileBackup(adapter),scope);
        assert.equal(result.state,'not verified');
        assert.ok(result.required && result.required>3_000_000);
        assert.equal(writes,1);
        assert.equal(result.needsAnotherDevice,false);
        assert.equal(result.reason,'Could not write files/Attachments/Photo.png to the backup on this device: FILE_NOTCREATED.'+
            ' This can mean the device is low on storage: the backup needs about 3.0 MB ('+result.required+' bytes).'+
            ' Free up space and try again. If it still fails, report this message.'+
            (scope==='full'?' You can also start the move from another device with more free storage.':''));
        assert.equal(result.partial,undefined);
        await assertOnlyEmptyContainers(adapter);
    });
}

for(const phase of ['container','delta','unverified'] as const){
    test('mobile Move counts the backup after mkdir fails for '+phase,async t=>{
        const {adapter,capture}=await setup(t);
        const mkdir=adapter.mkdir;
        let failedFolder='';
        adapter.mkdir=async p=>{
            if(phase==='container' || p.endsWith('/'+phase)){
                failedFolder=p;
                throw Error('Unable to create directory, unknown reason');
            }
            await mkdir(p);
        };
        const destination=await mobileBackup(adapter).forMove!('c'.repeat(64),phase==='delta');
        const result=await writeBackup(capture(content),destination,'full');
        assert.equal(result.state,'not verified');
        assert.ok(failedFolder && result.required && result.required>content.length);
        assert.equal(result.needsAnotherDevice,false);
        assert.equal(result.reason,'Could not create '+failedFolder+' for the backup on this device: Unable to create directory, unknown reason.'+
            ' This can mean the device is low on storage: the backup needs about '+result.required+' bytes.'+
            ' Free up space and try again. If it still fails, report this message. You can also start the move from another device with more free storage.');
    });
}

test('local backup leaves only an empty container if unverified mkdir fails',async t=>{
    const {adapter,run}=await setup(t);
    const mkdir=adapter.mkdir;
    adapter.mkdir=async p=>{
        if(p.endsWith('/unverified'))throw Error('Unable to create directory, unknown reason');
        await mkdir(p);
    };
    const result=await run();
    assert.equal(result.state,'not verified');
    assert.equal(result.partial,undefined);
    await assertOnlyEmptyContainers(adapter);
});

test('discarding a populated mobile Move output leaves verified and previous intact',async t=>{
    const {adapter}=await setup(t);
    const destination=await mobileBackup(adapter).forMove!('d'.repeat(64),true);
    const output=await destination.begin();
    const root=path.posix.dirname(output.location);
    for(const name of ['verified','previous']){
        await adapter.mkdir(root+'/'+name);
        await adapter.write(root+'/'+name+'/kept.md',name);
    }
    await output.write(file,content);
    assert.equal(await output.discard(),undefined);
    assert.equal(await adapter.exists(output.location),false);
    assert.equal(await output.discard(),undefined);
    for(const name of ['verified','previous']){
        assert.equal(new TextDecoder().decode(await adapter.readBinary(root+'/'+name+'/kept.md')),name);
    }
});

test('failed mobile cleanup reports the unverified location and preserves the write error',async t=>{
    const {adapter,run}=await setup(t);
    adapter.writeBinary=async()=>{throw Error('FILE_NOTCREATED')};
    adapter.rmdir=async()=>{throw Error('Permission denied')};
    const result=await run();
    assert.equal(result.state,'not verified');
    assert.match(result.reason,/FILE_NOTCREATED\. This can mean the device is low on storage/);
    assert.ok(result.partial && result.partial.endsWith('/unverified'));
    assert.ok(await adapter.exists(result.partial));
});

for(const operation of ['list','exists'] as const){
    test('mobile Move counts the backup after '+operation+' fails during setup',async t=>{
        const {adapter,capture}=await setup(t);
        let failedPath='';
        adapter[operation]=async p=>{
            failedPath=p;
            throw Error('FILE_NOTCREATED');
        };
        const destination=await mobileBackup(adapter).forMove!('e'.repeat(64),false);
        const result=await writeBackup(capture(content),destination);
        assert.equal(result.state,'not verified');
        assert.ok(result.required && result.required>content.length);
        if(operation==='list')assert.equal(failedPath,'/');
        else assert.match(failedPath,/\/previous$/);
        const action=operation==='list'?'list':'check';
        assert.equal(result.reason,'Could not '+action+' '+failedPath+' for the backup on this device: FILE_NOTCREATED.'+
            ' This can mean the device is low on storage: the backup needs about '+result.required+' bytes.'+
            ' Free up space and try again. If it still fails, report this message. You can also start the move from another device with more free storage.');
        assert.equal(result.needsAnotherDevice,false);
    });
}

test('mobile Move verifies a replacement even if previous cannot be removed yet',async t=>{
    const {adapter,capture}=await setup(t);
    const published:string[]=[];
    const destination=mobileBackup(adapter,p=>published.push(p));
    const move=()=>destination.forMove!('f'.repeat(64),false);
    const first=await writeBackup(capture(content),await move());
    assert.equal(first.state,'verified');
    const root=path.posix.dirname(first.location);
    const rmdir=adapter.rmdir;
    const previous=root+'/previous';
    adapter.rmdir=async(p,recursive)=>{
        if(p===previous)throw Error('Permission denied');
        await rmdir(p,recursive);
    };

    const replacement=new Uint8Array([42]);
    const second=await writeBackup(capture(replacement),await move());
    assert.equal(second.state,'verified',JSON.stringify(second));
    assert.equal(second.location,first.location);
    assert.deepEqual(published,[first.location,second.location]);
    const backup=await openBackup(mobileBackupDirectory(adapter,second.location));
    assert.deepEqual(await backup.read(file),replacement);
    assert.deepEqual(new Uint8Array(await adapter.readBinary(previous+'/'+file)),content);
    assert.equal(await adapter.exists(root+'/unverified'),false);

    adapter.rmdir=rmdir;
    const retry=await writeBackup(capture(replacement),await move());
    assert.equal(retry.state,'verified');
    assert.equal(retry.location,second.location);
    assert.equal(await adapter.exists(previous),false);
});

test('mobile backup reports an oversized read-back as a verification failure, not low storage',async t=>{
    const {adapter,run}=await setup(t);
    const stat=adapter.stat;
    adapter.stat=async p=>{
        const actual=await stat(p);
        return actual && p.endsWith('/'+file)?{...actual,size:0}:actual;
    };
    const writeBinary=adapter.writeBinary;
    adapter.writeBinary=(p,bytes)=>writeBinary(p,p.endsWith('/'+file)?new ArrayBuffer(bytes.byteLength+5):bytes);
    const result=await run();
    assert.equal(result.state,'not verified');
    assert.equal(result.reason,'Could not verify '+file+' in the backup on this device: saved contents differ');
    assert.equal(result.needsAnotherDevice,false);
});

test('standalone mobile backup keeps verified when publish completes but its rename rejects',async t=>{
    const {adapter,run}=await setup(t);
    const rename=adapter.rename;
    adapter.rename=async(from,to)=>{
        await rename(from,to);
        throw Error('native acknowledgement lost');
    };
    const result=await run();
    assert.equal(result.state,'verified',JSON.stringify(result));
    assert.ok(result.location.endsWith('/verified'));
    const backup=await openBackup(mobileBackupDirectory(adapter,result.location));
    assert.deepEqual(await backup.read(file),content);
});

test('standalone discard preserves verified data and refuses to reuse a backup timestamp',async t=>{
    t.mock.timers.enable({apis:['Date'],now:1000});
    const {adapter}=await setup(t);
    const output=await mobileBackup(adapter).begin();
    const container=path.posix.dirname(output.location);
    await adapter.mkdir(container+'/verified');
    await adapter.write(container+'/verified/kept.md','kept');
    await output.write(file,content);
    assert.equal(await output.discard(),undefined);
    assert.equal(await adapter.exists(output.location),false);
    assert.equal(await adapter.exists(container+'/verified/kept.md'),true);
    await assert.rejects(mobileBackup(adapter).begin(),/A backup already exists/);
    assert.equal(await adapter.exists(container+'/verified/kept.md'),true);
    t.mock.timers.tick(1);
    const empty=await mobileBackup(adapter).begin();
    assert.equal(await empty.discard(),undefined);
    assert.equal(await adapter.exists(path.posix.dirname(empty.location)),true);
});

test('a persistent refusal to remove previous does not block a Move retry',async t=>{
    const {adapter,capture}=await setup(t);
    const destination=mobileBackup(adapter);
    const move=()=>destination.forMove!('9'.repeat(64),false);
    const first=await writeBackup(capture(content),await move());
    assert.equal(first.state,'verified');
    const previous=path.posix.dirname(first.location)+'/previous';
    const rmdir=adapter.rmdir;
    adapter.rmdir=async(p,recursive)=>{
        if(p===previous)throw Error('Permission denied');
        await rmdir(p,recursive);
    };
    const replacement=new Uint8Array([42]);
    const second=await writeBackup(capture(replacement),await move());
    assert.equal(second.state,'verified',JSON.stringify(second));
    assert.equal(await adapter.exists(previous),true);
    const retry=await writeBackup(capture(replacement),await move());
    assert.equal(retry.state,'verified',JSON.stringify(retry));
    assert.deepEqual(await (await openBackup(mobileBackupDirectory(adapter,retry.location))).read(file),replacement);
    assert.equal(await adapter.exists(previous),true);
    // A further replacement is refused while both folders remain, and nothing is lost.
    const third=await writeBackup(capture(new Uint8Array([7])),await move());
    assert.equal(third.state,'not verified');
    assert.deepEqual(await (await openBackup(mobileBackupDirectory(adapter,retry.location))).read(file),replacement);
    assert.equal(await adapter.exists(previous),true);
});

async function copyTree(adapter:Awaited<ReturnType<typeof setup>>['adapter'],from:string,to:string){
    await adapter.mkdir(to);
    const entries=await adapter.list(from);
    for(const entry of entries.files)await adapter.writeBinary(to+entry.slice(from.length),await adapter.readBinary(entry));
    for(const entry of entries.folders)await copyTree(adapter,entry,to+entry.slice(from.length));
}

test('an ambiguous standalone publish that left an unrelated valid backup is a failure and keeps it',async t=>{
    t.mock.timers.enable({apis:['Date'],now:1000});
    const {adapter,run,capture}=await setup(t);
    const old=await run('returning device',new Uint8Array([1]));
    assert.equal(old.state,'verified');
    const rename=adapter.rename;
    adapter.rename=async(from,to)=>{
        await copyTree(adapter,old.location,to);
        await rename(from,from+'-moved');
        throw Error('native acknowledgement lost');
    };
    t.mock.timers.tick(1);
    const result=await writeBackup(capture(new Uint8Array([2])),mobileBackup(adapter),'returning device');
    assert.equal(result.state,'not verified',JSON.stringify(result));
    const folders=(await adapter.list('/')).folders;
    const kept=await Promise.all(folders.map(async f=>(await adapter.exists(f+'/verified'))?new Uint8Array(await adapter.readBinary(f+'/verified/'+file))[0]:undefined));
    assert.ok(kept.includes(1));
    assert.ok(!kept.includes(2));
});

test('an ambiguous first keyed publish that completed counts as published and verified',async t=>{
    const {adapter,capture}=await setup(t);
    const rename=adapter.rename;
    adapter.rename=async(from,to)=>{
        await rename(from,to);
        throw Error('native acknowledgement lost');
    };
    const result=await writeBackup(capture(new Uint8Array([2])),await mobileBackup(adapter).forMove!('8'.repeat(64),false),'returning device');
    assert.equal(result.state,'verified',JSON.stringify(result));
    assert.deepEqual(await (await openBackup(mobileBackupDirectory(adapter,result.location))).read(file),new Uint8Array([2]));
});

test('an ambiguous keyed publish that left an unrelated valid backup fails and keeps both folders',async t=>{
    const {adapter,capture}=await setup(t);
    const destination=mobileBackup(adapter);
    const first=await writeBackup(capture(new Uint8Array([1])),await destination.forMove!('7'.repeat(64),false),'returning device');
    assert.equal(first.state,'verified');
    const rename=adapter.rename;
    const root=path.posix.dirname(first.location);
    adapter.rename=async(from,to)=>{
        if(to===first.location){
            // The replacement's final rename: put the old content back under the final name, then reject.
            await copyTree(adapter,root+'/previous',to);
            throw Error('native acknowledgement lost');
        }
        await rename(from,to);
    };
    const second=await writeBackup(capture(new Uint8Array([2])),await destination.forMove!('7'.repeat(64),false),'returning device');
    assert.equal(second.state,'not verified',JSON.stringify(second));
    assert.deepEqual(await (await openBackup(mobileBackupDirectory(adapter,first.location))).read(file),new Uint8Array([1]));
    assert.equal(await adapter.exists(root+'/previous'),true);
});

test('a failure to create unverified never removes a sibling in a non-empty container',async t=>{
    const {adapter,run}=await setup(t);
    const mkdir=adapter.mkdir;
    let kept='';
    adapter.mkdir=async p=>{
        if(p.endsWith('/unverified')){
            const container=path.posix.dirname(p);
            await mkdir(container+'/verified');
            kept=container+'/verified/kept.md';
            await adapter.write(kept,'kept');
            throw Error('Unable to create directory, unknown reason');
        }
        await mkdir(p);
    };
    const result=await run();
    assert.equal(result.state,'not verified');
    assert.equal(new TextDecoder().decode(await adapter.readBinary(kept)),'kept');
});

test('mobile never removes a container folder',async t=>{
    const {adapter,run}=await setup(t);
    const rmdir=adapter.rmdir,calls:string[]=[];
    adapter.rmdir=async(p,recursive)=>{calls.push(p);await rmdir(p,recursive)};
    const writeBinary=adapter.writeBinary;
    adapter.writeBinary=async()=>{throw Error('FILE_NOTCREATED')};
    await run();
    adapter.writeBinary=writeBinary;
    assert.ok(calls.length>0);
    assert.ok(calls.every(p=>p.endsWith('/unverified')),calls.join(','));
});

test('the manifest is read once: a backup replaced after the comparison is not accepted',async t=>{
    t.mock.timers.enable({apis:['Date'],now:1000});
    const {adapter,capture}=await setup(t);
    const old=await writeBackup(capture(new Uint8Array([1])),mobileBackup(adapter),'returning device');
    assert.equal(old.state,'verified');
    const rename=adapter.rename;
    let manifestReads=0;
    const readBinary=adapter.readBinary;
    adapter.rename=async(from,to)=>{
        // The attempt's own backup lands under the final name, then the rename reports failure.
        await rename(from,to);
        throw Error('acknowledgement lost');
    };
    adapter.readBinary=async p=>{
        if(p.endsWith('/verified/inventory.json') && ++manifestReads===2){
            // A second read of the manifest would see a different, internally valid backup.
            return readBinary(old.location+'/inventory.json');
        }
        return readBinary(p);
    };
    t.mock.timers.tick(1);
    const result=await writeBackup(capture(new Uint8Array([2])),mobileBackup(adapter),'returning device');
    assert.equal(manifestReads,1,'inventory.json is read once after the ambiguous rename');
    assert.equal(result.state,'verified',JSON.stringify(result));
});

test('an unverified folder created before mkdir reported failure is removed, or reported when it cannot be',async t=>{
    for(const denied of [false,true]){
        const {adapter,run}=await setup(t);
        const mkdir=adapter.mkdir,rmdir=adapter.rmdir;
        adapter.mkdir=async p=>{
            await mkdir(p);
            if(p.endsWith('/unverified'))throw Error('Unable to create directory, unknown reason');
        };
        adapter.rmdir=async(p,recursive)=>{
            if(denied && p.endsWith('/unverified'))throw Error('Permission denied');
            await rmdir(p,recursive);
        };
        const result=await run();
        assert.equal(result.state,'not verified');
        if(denied){
            assert.ok(result.partial?.endsWith('/unverified'),JSON.stringify(result));
            assert.ok(result.reason.endsWith(' An unconfirmed backup folder may remain at '+result.partial+'.'));
        }else{
            assert.equal(result.partial,undefined);
            await assertOnlyEmptyContainers(adapter);
        }
    }
});

test('a completed rename followed by a manifest read error reports the unconfirmed folder',async t=>{
    const {adapter,run}=await setup(t);
    const rename=adapter.rename,readBinary=adapter.readBinary;
    let renamed=false;
    adapter.rename=async(from,to)=>{
        await rename(from,to);
        renamed=true;
        throw Error('acknowledgement lost');
    };
    adapter.readBinary=async p=>{
        if(renamed && p.endsWith('/verified/inventory.json'))throw Error('transient read failure');
        return readBinary(p);
    };
    const result=await run();
    assert.equal(result.state,'not verified');
    assert.ok(result.partial?.endsWith('/verified'),JSON.stringify(result));
    assert.ok(result.reason.endsWith(' An unconfirmed backup folder may remain at '+result.partial+'.'));
});

test('an identical re-backup whose rename failed without moving removes its staging folder, or reports it',async t=>{
    t.mock.timers.enable({apis:['Date'],now:1000});
    for(const denied of [false,true]){
        const {adapter,capture}=await setup(t);
        const first=await writeBackup(capture(content),mobileBackup(adapter),'returning device');
        assert.equal(first.state,'verified');
        const rename=adapter.rename,rmdir=adapter.rmdir;
        adapter.rename=async(from,to)=>{
            // The destination already holds an identical backup and the source stays in place.
            await copyTree(adapter,first.location,to);
            throw Error('acknowledgement lost');
        };
        adapter.rmdir=async(p,recursive)=>{
            if(denied && p.endsWith('/unverified'))throw Error('Permission denied');
            await rmdir(p,recursive);
        };
        void rename;
        t.mock.timers.tick(1);
        const result=await writeBackup(capture(content),mobileBackup(adapter),'returning device');
        if(result.state!=='verified'){
            // The copied manifest matches only if this attempt wrote identical bytes.
            assert.fail(JSON.stringify(result));
        }
        const containers=(await adapter.list('/')).folders;
        const staged=(await Promise.all(containers.map(async c=>(await adapter.exists(c+'/unverified'))?c+'/unverified':undefined))).filter(Boolean);
        if(denied){
            assert.equal(staged.length,1);
            assert.equal(result.partial,staged[0]);
        }else{
            assert.equal(staged.length,0);
            assert.equal(result.partial,undefined);
        }
    }
});
