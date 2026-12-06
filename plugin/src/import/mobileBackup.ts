import {moveFolder} from './backupFolder';
import type {DataAdapter} from 'obsidian';
import {visiblePath} from '../core/table/path';
import type {BackupDestination,BackupDirectory} from './writer';

type Adapter=Pick<DataAdapter,'exists'|'mkdir'|'list'|'readBinary'|'write'|'writeBinary'|'stat'|'rename'|'rmdir'>;
const rootPattern=/^\.ownsync-backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z(?:-[a-f0-9]{64}(?:\/delta)?)?\/(verified|unverified)$/;
const full=()=>Object.assign(Error('The backup could not be written on this device.'),{code:'ENOSPC'});

function backupWriteError(relative:string,path:string,error:unknown){
    const details=error && typeof error==='object'?error:{};
    if(('code' in details && (details.code==='ENOSPC' || details.code==='EDQUOT')) ||
        ('name' in details && details.name==='QuotaExceededError'))return full();
    const message='message' in details?String(details.message):String(error);
    const detail=message.split(path).join(' ').split(relative).join(' ');
    if(/\bENOSPC\b|\bEDQUOT\b|no space left on device|not enough space|disk quota exceeded|QuotaExceededError/i.test(detail))return full();
    return Object.assign(Error('Could not write '+relative+' to the backup on this device: '+message),{cause:error});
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
export function mobileBackup(adapter:Adapter,verified?:(location:string)=>void):BackupDestination{
    const available=async()=>Number.MAX_SAFE_INTEGER;
    function output(root:string,publish:()=>Promise<string>){
        const folders=new Set([root]);
        return {
            ...mobileBackupDirectory(adapter,root),location:root,
            async write(relative:string,bytes:Uint8Array){
                if(!visiblePath(relative))throw Error('Invalid mobile backup path.');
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
                    if(bytes.length===0)await adapter.write(file,'');
                    else await adapter.writeBinary(file,Uint8Array.from(bytes).buffer);
                    if((await adapter.stat(file))?.size!==bytes.length){
                        const saved=new Uint8Array(await adapter.readBinary(file));
                        if(saved.length<bytes.length)throw full();
                        if(saved.length!==bytes.length || !saved.every((byte,index)=>byte===bytes[index]))
                            throw Error('Saved contents do not match the original.');
                    }
                }catch(error){throw backupWriteError(relative,target,error)}
            },
            async publish(){const location=await publish();verified?.(location);return location},
            discard:async()=>root,
        };
    }
    return {
        forMove:(key,delta)=>moveFolder(key,delta,'.ownsync-backup-',{
            containers:async()=>(await adapter.list('/')).folders,
            createContainer:async p=>{await adapter.mkdir(p);return p},exists:p=>adapter.exists(p),
            mkdir:p=>adapter.mkdir(p),rename:(a,b)=>adapter.rename(a,b),remove:p=>adapter.rmdir(p,true),
            directory:p=>mobileBackupDirectory(adapter,p),output,
        },available),
        // DataAdapter has no capacity query. The writer counts the complete requirement on refusal.
        available,
        async begin(){
            const container='.ownsync-backup-'+new Date().toISOString().replace(/[:.]/g,'-');
            if(await adapter.exists(container))throw Error('A backup already exists at '+container+'.');
            const root=container+'/unverified',location=container+'/verified';
            try{await adapter.mkdir(container)}catch(error){throw backupWriteError(container,container,error)}
            try{await adapter.mkdir(root)}catch(error){throw backupWriteError('unverified',root,error)}
            return output(root,async()=>{await adapter.rename(root,location);return location});
        },
    };
}
