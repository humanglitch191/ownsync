import type {TFile} from 'obsidian';
import {visiblePath} from '../core/table/path';

// The vault index exposes paths, but the review-safe way to enumerate them is
// one adapter.list() per folder. This module walks that tree without ever
// trusting an entry the index has not loaded as a TFile or TFolder.
export type VaultFileFilter = (path:string)=>boolean;
export type VaultSelection = VaultFileFilter | {
    file?:VaultFileFilter;
    folder?:VaultFileFilter;
};
export type VaultView = {
    adapter:{list(path:string):Promise<{files:string[];folders:string[]}>};
    getFileByPath(path:string):TFile|null;
    getFolderByPath(path:string):{path:string}|null;
};

const ROOT='/';

export function vaultPathIncluded(configDir:string,path:string):boolean{
    return visiblePath(path)&&path!==configDir&&!path.startsWith(configDir+'/');
}

const normalize=(path:string)=>path.replace(/^\/+/,'').replace(/\/+$/,'');

// adapter.list() returns exact vault-relative children for both '' and '/', so
// raw entries are checked as-is. A leading slash is not repaired into a path.
function directChild(directory:string,path:string):boolean{
    if(!directory)return path!==''&&!path.includes('/');
    return path.startsWith(directory+'/')&&path.length>directory.length+1&&
        !path.slice(directory.length+1).includes('/');
}

function allows(selection:VaultSelection,folder:boolean,path:string):boolean{
    if(typeof selection==='function')return selection(path);
    return (folder?selection.folder:selection.file)?.(path)??true;
}

function folderPresent(vault:VaultView,path:string):boolean{
    if(!path||path===ROOT)return true;
    const folder=vault.getFolderByPath(path);
    return !!folder&&folder.path===path;
}

function gone(error:unknown):boolean{
    const code=(error as {code?:unknown}|null)?.code;
    return code==='ENOENT'||code==='ENOTDIR';
}

/** Every loaded file under root, walking eligible folders only. */
export async function discoverVaultFiles(vault:VaultView,selection:VaultSelection=()=>true,root:string=ROOT):Promise<TFile[]>{
    const start=normalize(root),found=new Map<string,TFile>(),files=new Set<TFile>(),visited=new Set<string>();
    const pending:string[]=[start];
    while(pending.length){
        const directory=pending.pop()!;
        if(visited.has(directory)||!folderPresent(vault,directory))continue;
        visited.add(directory);
        let entries:{files:string[];folders:string[]};
        try{entries=await vault.adapter.list(directory||ROOT)}
        catch(error){if(directory&&gone(error))continue;throw error}
        // The folder may have been removed while adapter.list() was in flight.
        if(directory&&!folderPresent(vault,directory))continue;
        for(const path of entries.files){
            if(!directChild(directory,path)||!allows(selection,false,path)||found.has(path))continue;
            const file=vault.getFileByPath(path);
            if(!file||file.path!==path||files.has(file))continue;
            found.set(path,file);
            files.add(file);
        }
        for(const path of entries.folders){
            if(!directChild(directory,path)||!allows(selection,true,path)||visited.has(path))continue;
            if(!folderPresent(vault,path))continue;
            pending.push(path);
        }
    }
    return [...found.values()];
}

type Mutation=(inventory:VaultInventory)=>void;

/** A synchronous snapshot for callers such as localWaiting(), fed by vault events. */
export class VaultInventory {
    private byPath=new Map<string,TFile>();
    private pending:Mutation[]|undefined;
    private scanning:Promise<void>=Promise.resolve();
    constructor(private readonly vault:VaultView,private readonly selection:VaultSelection=()=>true){}

    files():TFile[]{return [...this.byPath.values()]}

    private change(mutation:Mutation){
        if(this.pending)this.pending.push(mutation);
        else mutation(this);
    }

    /** Rescans the vault, or one folder subtree; folder scans run one at a time. */
    refresh(root:string=ROOT):Promise<void>{
        const run=this.scanning.then(()=>this.scan(root),()=>this.scan(root));
        this.scanning=run.catch(()=>{});
        return run;
    }

    private async scan(root:string):Promise<void>{
        const base=normalize(root),journal:Mutation[]=[],previous=this.pending;
        if(base&&!folderPresent(this.vault,base)){
            this.removeTree(base);
            return;
        }
        this.pending=journal;
        try{
            const found=await discoverVaultFiles(this.vault,this.selection,root);
            this.pending=previous;
            // A removed folder wins over an in-flight snapshot of its children.
            if(base&&!folderPresent(this.vault,base))this.removeTree(base);
            else this.change(inventory=>{
                if(!base)inventory.byPath=new Map(found.map(file=>[file.path,file]));
                else{
                    for(const path of [...inventory.byPath.keys()])
                        if(path===base||path.startsWith(base+'/'))inventory.byPath.delete(path);
                    for(const file of found)if(allows(inventory.selection,false,file.path))inventory.byPath.set(file.path,file);
                }
            });
        }finally{
            this.pending=previous;
            // Whatever happened to the walk, events observed during it still apply;
            // a discovery error propagates after this replay.
            for(const mutation of journal)mutation(this);
        }
    }

    add(file:TFile):void{
        this.change(inventory=>{
            if(!allows(inventory.selection,false,file.path)){inventory.byPath.delete(file.path);return}
            const loaded=inventory.vault.getFileByPath(file.path);
            if(loaded&&loaded.path===file.path)inventory.byPath.set(file.path,loaded);
        });
    }

    remove(path:string,file?:TFile):void{
        this.change(inventory=>{
            if(!file||inventory.byPath.get(path)===file)inventory.byPath.delete(path);
        });
    }

    removeTree(path:string):void{
        const base=normalize(path);
        this.change(inventory=>{
            if(!base){inventory.byPath.clear();return}
            for(const entry of [...inventory.byPath.keys()])
                if(entry===base||entry.startsWith(base+'/'))inventory.byPath.delete(entry);
        });
    }

    rename(from:string,to:string):void{
        const old=normalize(from),next=normalize(to);
        this.change(inventory=>{
            inventory.byPath.delete(old);
            if(!allows(inventory.selection,false,next))return;
            const loaded=inventory.vault.getFileByPath(next);
            if(loaded&&loaded.path===next)inventory.byPath.set(next,loaded);
        });
    }

    /** A folder rename moves every cached path beneath it, revalidated against the index. */
    renameTree(from:string,to:string):void{
        const old=normalize(from),next=normalize(to);
        this.change(inventory=>{
            for(const [path] of [...inventory.byPath]){
                if(path!==old&&!path.startsWith(old+'/'))continue;
                const moved=next+path.slice(old.length);
                inventory.byPath.delete(path);
                if(!allows(inventory.selection,false,moved))continue;
                const loaded=inventory.vault.getFileByPath(moved);
                if(loaded&&loaded.path===moved)inventory.byPath.set(moved,loaded);
            }
        });
    }
}
