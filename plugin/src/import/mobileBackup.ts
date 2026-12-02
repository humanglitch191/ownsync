import {moveFolder} from './backupFolder';
import type {DataAdapter} from 'obsidian';
import {visiblePath} from '../core/table/path';
import type {BackupDestination,BackupDirectory} from './writer';

type Adapter=Pick<DataAdapter,'exists'|'mkdir'|'list'|'readBinary'|'writeBinary'|'stat'|'rename'|'rmdir'>;
const rootPattern=/^\.ownsync-backup-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z(?:-[a-f0-9]{64}(?:\/delta)?)?\/(verified|unverified)$/;
const full=()=>Object.assign(Error('The backup could not be written on this device.'),{code:'ENOSPC'});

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
                const parts=relative.split('/');let dir=root;
                try{
                    for(const name of parts.slice(0,-1)){
                        dir+='/'+name;
                        if(!folders.has(dir)){await adapter.mkdir(dir);folders.add(dir)}
                    }
                    const file=root+'/'+relative;
                    await adapter.writeBinary(file,Uint8Array.from(bytes).buffer);
                    if((await adapter.stat(file))?.size!==bytes.length)throw full();
                }catch{throw full()}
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
            try{await adapter.mkdir(container);await adapter.mkdir(root)}catch{throw full()}
            return output(root,async()=>{await adapter.rename(root,location);return location});
        },
    };
}
