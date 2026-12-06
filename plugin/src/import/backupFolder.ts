import {openBackup,type BackupDestination,type BackupDirectory} from './writer';

type Output=Awaited<ReturnType<BackupDestination['begin']>>;
interface FolderPort {
    containers():Promise<string[]>;
    createContainer(name:string):Promise<string>;
    exists(path:string):Promise<boolean>;
    mkdir(path:string):Promise<unknown>;
    rename(from:string,to:string):Promise<unknown>;
    remove(path:string):Promise<unknown>;
    directory(path:string):BackupDirectory;
    output(path:string,publish:()=>Promise<string>):Output;
}

// The vault, member and move generation identify one private backup. 'previous'
// bridges the two renames on filesystems that cannot replace a populated folder.
export async function moveFolder(key:string,delta:boolean,prefix:string,port:FolderPort,available:BackupDestination['available']):Promise<BackupDestination>{
    if(!/^[a-f0-9]{64}$/.test(key))throw Error('Invalid backup identity.');
    const suffix='-'+key;
    const matches=(await port.containers()).filter(p=>{
        const name=p.split(/[\\/]/).pop()!;
        return name.startsWith(prefix) && name.endsWith(suffix) &&
            /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/.test(name.slice(prefix.length,-suffix.length));
    });
    if(matches.length>1)throw Error('More than one backup matches this move. Keep both and choose another destination.');
    const container=matches[0]??await port.createContainer(prefix+new Date().toISOString().replace(/[:.]/g,'-')+suffix);
    const root=delta?container+'/delta':container;
    if(delta && !await port.exists(root))await port.mkdir(root);
    const verified=root+'/verified',pending=root+'/unverified',previous=root+'/previous';
    if(await port.exists(previous)){
        if(await port.exists(verified)){
            await openBackup(port.directory(verified));
            await port.remove(previous);
        }
        else await port.rename(previous,verified);
    }
    if(await port.exists(pending))await port.remove(pending);
    const existing=await port.exists(verified)?{directory:port.directory(verified),location:verified}:undefined;
    return {available,existing,async begin(){
        await port.mkdir(pending);
        return port.output(pending,async()=>{
            if(existing)await port.rename(verified,previous);
            await port.rename(pending,verified);
            if(existing)try{await port.remove(previous)}catch{
                // The verified backup is already published. Setup on the next retry can remove previous.
            }
            return verified;
        });
    }};
}
