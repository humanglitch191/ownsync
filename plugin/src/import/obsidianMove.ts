import {validVaultPath} from '../engine/client/seal';
import {FileSystemAdapter, MarkdownView, Platform, requestUrl, type App} from 'obsidian';
import {concat,hex} from '../../../protocol/ownsync';
import {visiblePath} from '../core/table/path';
import {discoverVaultFiles} from '../adapter/inventory';
import type {ClientDatabase} from '../engine/client/database';
import type {ItemSeal} from '../engine/client/seal';
import type {VaultKeys} from '../keys';
import {backupEditor} from './backup';
import {legacyBackupReads} from './backupReads';
import {desktopBackup,desktopBackupDirectory} from './desktopBackup';
import {mobileBackup,mobileBackupDirectory,mobileBackupMessage} from './mobileBackup';
import {frozenReads} from './frozen';
import {moveVault,type MoveHost} from './moveVault';
export {moveExplanation} from './move';

export async function move(app:App, pluginDir:string, host:string, vaultId:string, keys:VaultKeys, db:ClientDatabase, codec:ItemSeal,
    folder:string|null, readFile:(path:string)=>Promise<Uint8Array>, show:(text:string)=>void,
    membershipRecord:MoveHost['membershipRecord'],signal:AbortSignal){
    const vault=app.vault, a=vault.adapter, scratch=pluginDir+'/attachments/'+vaultId;
    const desktop=Platform.isDesktopApp && a instanceof FileSystemAdapter?{
        adapter:a,
        fs:window.require('fs/promises') as typeof import('fs/promises'),
        path:window.require('path') as typeof import('path'),
    }:undefined;
    const dest=desktop?await desktopBackup(desktop.fs,desktop.path,desktop.adapter.getBasePath(),folder!):mobileBackup(a,p=>show(mobileBackupMessage(p)));
    const directory=(location:string)=>desktop?desktopBackupDirectory(desktop.fs,desktop.path,location):mobileBackupDirectory(a,location);
    const included=(p:string)=>visiblePath(p)&&p!==vault.configDir&&!p.startsWith(vault.configDir+'/');
    const stat=async(p:string)=>{
        const entry=await a.stat(p);
        return entry?.type==='file'?{path:p,size:entry.size,mtime:entry.mtime}:undefined;
    };
    const left=new Set<string>();
    async function* privateFiles(dir=scratch):ReturnType<import('./backup').LegacyPrivateSource['privateFiles']>{
        if(!await a.exists(dir))return;
        if(desktop){
            const {adapter,fs,path}=desktop;
            const absolute=path.join(adapter.getBasePath(),dir);
            if(await fs.realpath(absolute)!==path.join(await fs.realpath(adapter.getBasePath()),dir))throw Error('Unexpected linked scratch folder.');
        }
        const entries=await a.list(dir);
        for(const p of [...entries.files,...entries.folders]){
            if(!p.startsWith(dir+'/')||p.slice(dir.length+1).includes('/')||!visiblePath(p.slice(scratch.length+1)))throw Error('Unexpected scratch entry.');
        }
        for(const p of entries.files){
            const entry=await stat(p);
            if(!entry)throw Error('Missing scratch file '+p);
            yield !validVaultPath(p.slice(scratch.length+1)) || entry.size>codec.allowance.bytes?{left:entry}:{path:p.slice(scratch.length+1),bytes:await readFile(p)};
        }
        for(const p of entries.folders)yield* privateFiles(p);
    }
    const post:MoveHost['post']=async(url,body)=>{
        signal.throwIfAborted();
        const r=await requestUrl({url,method:'POST',contentType:'application/octet-stream',body:Uint8Array.from(body).buffer,throw:false});
        return {status:r.status,bytes:new Uint8Array(r.arrayBuffer)};
    };
    function* epochs():Generator<readonly [number,Uint8Array]>{
        for(let epoch=keys.epoch;epoch>=0;epoch--){
            const key=keys.keyFor(epoch);
            if(key)yield [epoch,key];
        }
    }
    const historyId=()=>{
        const value:unknown=app.loadLocalStorage('ownsync-history-id');
        return typeof value==='string'?value:undefined;
    };
    let reader:ReturnType<typeof frozenReads>|undefined;
    const source:MoveHost['source']=(status,chunk)=>({
        phone:!desktop,leftInPlace:p=>left.add(p),factory:indexedDB,vaultId,snapshotJsonLimit:codec.allowance.bytes,historyId:historyId(),naming:{vault:keys.vaultId,first:keys.keyFor(0)!},
        files:{stat,readBinary:async p=>{if(!included(p))throw Error('Expected a visible vault file.');if(((await stat(p))?.size??Infinity)>codec.allowance.bytes)throw Error('File changed before reading '+p);return readFile(p)},
            list:async()=>(await discoverVaultFiles(vault,included)).map(f=>({path:f.path,size:f.stat.size,mtime:f.stat.mtime}))},
        editors:()=>app.workspace.getLeavesOfType('markdown').flatMap(leaf=>{
            const v=leaf.view;
            if(!(v instanceof MarkdownView && v.editor && v.file && included(v.file.path)))return [];
            const disk=v as MarkdownView & {lastSavedData?:string;saving?:boolean};
            return backupEditor((leaf as typeof leaf&{id:string}).id,v.file.path,v.editor,v.file.stat.size,codec.allowance.bytes,
                disk.saving===false?disk.lastSavedData??undefined:undefined);
        }),privateFiles,
        ...legacyBackupReads({openingBytes:desktop?undefined:codec.allowance.bytes,vault:keys.vaultId,epochs:epochs(),hasBackedHistory:status.hasBackedHistory,
            async read(route,id){
                const reply=await post(new URL('/vault/'+hex(keys.vaultId)+route,host).href,concat(await keys.token(),id));
                if(reply.status!==200)throw Error('Could not read the legacy backup source ('+reply.status+').');
                return Uint8Array.from(reply.bytes).buffer;
            },chunk:chunk??(async name=>(await (reader??=frozenReads(host,keys,false))).chunk(name))})
    });
    try{return await moveVault({host,vaultId,keys,db,codec,directory,source,post,destination:dest,factory:indexedDB,membershipRecord})}
    finally{if(left.size)show('Left in this vault, uncopied:\n'+[...left].join('\n'));if(reader)await reader.then(r=>r.close(),()=>{})}
}
