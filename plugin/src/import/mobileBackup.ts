import {moveFolder,publishedAfterFailure,type Publish} from './backupFolder';
import type {DataAdapter} from 'obsidian';
import {visiblePath} from '../core/table/path';
import type {BackupDestination,BackupDirectory} from './writer';

type Adapter=Pick<DataAdapter,'exists'|'mkdir'|'list'|'readBinary'|'write'|'writeBinary'|'stat'|'rename'|'rmdir'>;
const rootPattern=/^\.ownsync-backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z(?:-[a-f0-9]{64}(?:\/delta)?)?\/(verified|unverified)$/;
const full=()=>Object.assign(Error('The backup could not be written on this device.'),{code:'ENOSPC'});
const maxWriteAttempts=3;

function backupError(action:string,error:unknown,...paths:string[]){
    const details=error && typeof error==='object'?error:{};
    if(('code' in details && (details.code==='ENOSPC' || details.code==='EDQUOT')) ||
        ('name' in details && details.name==='QuotaExceededError'))return full();
    const message='message' in details?String(details.message):String(error);
    const detail=paths.reduce((text,path)=>text.split(path).join(' '),message);
    if(/\bENOSPC\b|\bEDQUOT\b|no space left on device|not enough space|disk quota exceeded|QuotaExceededError/i.test(detail))return full();
    const wrapped=Object.assign(Error(action+' on this device: '+message),{cause:error});
    const possible=('code' in details && details.code==='EMAYBESPACE') || /\bFILE_NOTCREATED\b|Unable to create directory/i.test(detail);
    return possible?Object.assign(wrapped,{code:'EMAYBESPACE'}):wrapped;
}

export function mobileBackupDirectory(adapter:Adapter,root:string):BackupDirectory {
    if(!rootPattern.test(root))throw Error('Invalid mobile backup folder.');
    function child(p:string){
        if(!visiblePath(p))throw Error('Invalid backup file.');
        return root+'/'+p;
    }
    return {
        async list(){
            const pending=[root],files:string[]=[];
            while(pending.length){
                const dir=pending.pop()!,entries=await adapter.list(dir);
                for(const path of [...entries.files,...entries.folders]){
                    if(!path.startsWith(dir+'/') || path.slice(dir.length+1).includes('/') || !visiblePath(path.slice(root.length+1)))
                        throw Error('Unexpected mobile backup entry.');
                }
                pending.push(...entries.folders);
                for(const file of entries.files)files.push(file.slice(root.length+1));
            }
            return files;
        },
        read:async p=>new Uint8Array(await adapter.readBinary(child(p))),
    };
}
export function mobileBackupMessage(location:string){
    return 'Your verified backup is in '+location+' inside this vault. You can delete that folder once everything is on your devices.';
}
export function mobileBackup(adapter:Adapter,verified?:(location:string)=>void,backupBytes?:number):BackupDestination{
    // One confirmation covers every new file, including inventory, Worker history
    // and a later frozen delta. Reopening a verified backup spends nothing.
    let remaining=backupBytes;
    const available=async()=>Number.MAX_SAFE_INTEGER;
    const list=(p:string)=>adapter.list(p).catch((error:unknown)=>{throw backupError('Could not list '+p+' for the backup',error,p)});
    const exists=(p:string)=>adapter.exists(p).catch((error:unknown)=>{throw backupError('Could not check '+p+' for the backup',error,p)});
    const mkdir=(p:string)=>adapter.mkdir(p).catch((error:unknown)=>{throw backupError('Could not create '+p+' for the backup',error,p)});
    const rename=(a:string,b:string)=>adapter.rename(a,b).catch((error:unknown)=>{throw backupError('Could not rename '+a+' to '+b+' for the backup',error,a,b)});
    const remove=(p:string)=>adapter.rmdir(p,true).catch((error:unknown)=>{throw backupError('Could not remove '+p+' for the backup',error,p)});
    function output(root:string,publish:Publish){
        const folders=new Set([root]);
        let published=false,manifest:Uint8Array|undefined,left:string|undefined;
        return {
            ...mobileBackupDirectory(adapter,root),location:root,leftover:()=>left,
            async write(relative:string,bytes:Uint8Array){
                if(!visiblePath(relative))throw Error('Invalid mobile backup path.');
                if(remaining!==undefined){
                    // Allow for small files taking a whole block. Charge once across short-write retries.
                    const cost=Math.max(1,Math.ceil(bytes.length/4096))*4096;
                    if(cost>remaining)throw Error('The backup needs more than the space you confirmed. Keep the vault and any existing backup. Free up more space outside the vault and check Android Settings → Storage.');
                    remaining-=cost;
                }
                const parts=relative.split('/');let dir=root,target=root;
                try{
                    for(const name of parts.slice(0,-1)){
                        dir+='/'+name;
                        if(folders.has(dir))continue;
                        target=dir;
                        try{await adapter.mkdir(dir)}catch(error){
                            const existing=await adapter.stat(dir).catch(()=>null);
                            if(existing?.type!=='folder')throw error;
                        }
                        folders.add(dir);
                    }
                    const file=root+'/'+relative;
                    target=file;
                    const payload=bytes.length?Uint8Array.from(bytes).buffer:undefined;
                    let savedLength=0,short=true;
                    // Android can report a successful write that leaves an empty file.
                    for(let attempt=0;attempt<maxWriteAttempts;attempt++){
                        if(payload)await adapter.writeBinary(file,payload);
                        else await adapter.write(file,'');
                        if((await adapter.stat(file))?.size===bytes.length){
                            if(relative==='inventory.json')manifest=bytes.slice();
                            return;
                        }
                        const saved=new Uint8Array(await adapter.readBinary(file));
                        savedLength=saved.length;
                        short=savedLength<bytes.length;
                        if(savedLength===bytes.length && saved.every((byte,index)=>byte===bytes[index])){
                            if(relative==='inventory.json')manifest=bytes.slice();
                            return;
                        }
                    }
                    if(!short)throw Object.assign(Error('Could not verify '+relative+' in the backup on this device: saved contents differ'),{verification:true});
                    throw Object.assign(Error('the saved file has '+savedLength+' of '+bytes.length+' bytes after '+maxWriteAttempts+' attempts'),{code:'EMAYBESPACE'});
                }catch(error){
                    if(error instanceof Error && 'verification' in error)throw error;
                    throw backupError('Could not write '+relative+' to the backup',error,target,relative);
                }
            },
            async publish(){
                const location=await publish(()=>manifest,p=>{left=p});
                published=true;
                verified?.(location);
                return location;
            },
            async discard(){
                if(published)return;
                try{await remove(root)}catch{
                    if(await exists(root).catch(()=>true))return root;
                }
                // The container stays: Android's rmdir is recursive whatever the flag, so an empty parent is left alone.
            },
        };
    }
    return {
        async forMove(key,delta){
            try{
                return await moveFolder(key,delta,'.ownsync-backup-',{
                    containers:async()=>(await list('/')).folders,
                    createContainer:async p=>{await mkdir(p);return p},exists,
                    mkdir,rename,remove,directory:p=>mobileBackupDirectory(adapter,p),output,
                },available);
            }catch(error){
                if(!(error instanceof Error) || !('code' in error) ||
                    (error.code!=='ENOSPC' && error.code!=='EMAYBESPACE'))throw error;
                // Let the writer count the required bytes even if folder setup failed.
                return {available,async begin(){throw error}};
            }
        },
        // DataAdapter has no capacity query. The writer counts the complete requirement on refusal.
        available,
        async begin(){
            const container='.ownsync-backup-'+new Date().toISOString().replace(/[:.]/g,'-');
            if(await exists(container))throw Error('A backup already exists at '+container+'.');
            const root=container+'/unverified',location=container+'/verified';
            await mkdir(container);
            try{await mkdir(root)}catch(error){
                // The failure may have been reported after the folder was created. Remove only our own staging folder.
                try{if(await exists(root))await remove(root)}catch{throw Object.assign(error as Error,{partial:root})}
                throw error;
            }
            return output(root,async(manifest,leftover)=>{
                try{await rename(root,location)}catch(error){
                    const published=await publishedAfterFailure(()=>adapter.exists(location),mobileBackupDirectory(adapter,location),manifest());
                    if(!published){
                        if(published===undefined && error && typeof error==='object')Object.assign(error,{partial:location});
                        throw error;
                    }
                    try{if(await exists(root))await remove(root)}catch{leftover(root)}
                }
                return location;
            });
        },
    };
}
